// Supporter billing: the supporter tier's rules and every Stripe-driven change to a login's supporter state.
// It takes the Stripe client to use, shaped like the Stripe SDK: the real one in production, an in-memory one in tests
// (test/fake-stripe.js). Routes keep sign-in, the form token, whether the tier is on, and the pages and status codes.
const crypto = require('crypto');
const { db } = require('./db');
const { configuredPlans } = require('./support-plans');

const GRACE = 3 * 86400000; // Stripe retries a failed renewal for a few days before giving up
const LIVE = ['active', 'trialing', 'past_due', 'incomplete']; // a second subscription is refused while one of these exists
const ENDED = ['canceled', 'incomplete_expired']; // nothing left to cancel
// Bound each Stripe request while checkout or deletion holds a login's queue.
const LOCKED_STRIPE_OPTIONS = { timeout: 10000, maxNetworkRetries: 0 };
const NO_MINOR_UNIT = new Set('BIF CLP DJF GNF JPY KMF KRW MGA PYG RWF VND VUV XAF XOF XPF'.split(' '));
class BadSignature extends Error {}

// Checkout buys one unit per billing period. Quote only active, fixed prices with that same cadence.
function offerAmount(price, interval) {
  const { active, billing_scheme, currency, recurring, transform_quantity, unit_amount } = price;
  if (!active || billing_scheme !== 'per_unit' || transform_quantity || !Number.isSafeInteger(unit_amount) || unit_amount < 0
      || recurring?.usage_type !== 'licensed' || recurring.interval !== interval || recurring.interval_count !== 1) return '';
  // Stripe's special cases (https://docs.stripe.com/currencies): ISK and UGX use two API decimals
  // but charge whole amounts. HUF keeps two decimals for charges even though payouts use whole amounts.
  const code = currency.toUpperCase();
  const format = (options) => new Intl.NumberFormat('en-US', { style: 'currency', currency: code, currencyDisplay: 'code', ...options });
  if (code === 'ISK' || code === 'UGX') return format({ maximumFractionDigits: 0, minimumFractionDigits: 0 }).format(unit_amount / 100);
  const digits = NO_MINOR_UNIT.has(code) ? 0 : Math.max(2, format().resolvedOptions().maximumFractionDigits);
  return format({ minimumFractionDigits: digits, maximumFractionDigits: digits }).format(unit_amount / 10 ** digits);
}

// cfg for the prices and base URL; logins (src/logins.js) so an extra site pays for its login
function createBilling({ cfg, logins, stripe, webhookSecret }) {
  const byId = db.prepare('SELECT * FROM users WHERE id = ?');
  const plans = configuredPlans(cfg);

  // Signup and both Supporter pages share cached, public-only prices. Coalesce simultaneous reads
  // and retry unquoted prices sooner so a Stripe outage doesn't hold up free signups.
  let cachedOffers;
  let offersExpire = 0;
  function offers() {
    if (Date.now() < offersExpire) return cachedOffers;
    offersExpire = Infinity;
    cachedOffers = Promise.all(plans.map(async ({ key, label, interval, price }) => {
      let amount = '';
      try {
        amount = offerAmount(await stripe.prices.retrieve(price, {}, { timeout: 1500, maxNetworkRetries: 0 }), interval);
      } catch (e) {
        console.error('stripe price lookup failed:', e.message);
      }
      return { key, label, interval, amount };
    })).then((results) => {
      offersExpire = Date.now() + (results.every(({ amount }) => amount) ? 300000 : 30000);
      return results;
    });
    return cachedOffers;
  }

  // a subscription's state sets supporter_until: paid up to the period's end (plus a few days for a late renewal), or over now
  async function apply(sub) {
    // by customer only: checkout stores it before payment, and a bare user id can belong to a new login after a deletion
    const login = db.prepare('SELECT * FROM users WHERE stripe_customer_id = ?').get(String(sub.customer));
    if (!login) return;
    // newer Stripe API versions keep the period on each item
    const item = sub.items?.data?.[0];
    const start = (item?.current_period_start ?? sub.current_period_start ?? 0) * 1000;
    const end = (item?.current_period_end ?? sub.current_period_end ?? 0) * 1000;
    let until = null;
    if (['active', 'trialing'].includes(sub.status) && end) until = end + GRACE;
    // a failed renewal already moved the period on, but only the one before it was paid: perks run the grace days past it
    else if (sub.status === 'past_due' && start) until = start + GRACE;
    else if (['canceled', 'unpaid', 'incomplete_expired'].includes(sub.status)) {
      // a late event about an old subscription must not end perks a newer one is paying for
      for await (const other of stripe.subscriptions.list({ customer: String(sub.customer), status: 'all' })) {
        if (other.id !== sub.id && ['active', 'trialing', 'past_due'].includes(other.status)) return;
      }
      until = Math.min(login.supporter_until, Date.now());
    }
    // Keep the signup choice available through canceled and failed checkouts. A confirmed subscription fulfills it.
    db.prepare(`UPDATE users SET supporter_until = COALESCE(@until, supporter_until),
      signup_support_plan = CASE WHEN @fulfilled THEN '' ELSE signup_support_plan END WHERE id = @id`)
      .run({ until, fulfilled: Number(['active', 'trialing'].includes(sub.status) && until > Date.now()), id: login.id });
  }

  // { url } to send the member to Stripe Checkout, { already: true } while they support or a subscription is live, or
  // { gone: true } when the login was deleted while Stripe answered.
  // Throws when Stripe can't be reached. A checkout holds its login (logins.exclusive), so two at once can't both find no
  // open checkout and each make one (the second waits, then reuses what the first made), and a deletion of the login
  // waits for it and then expires what it made; a checkout that waited on a deletion finds the login gone.
  function checkout(site, plan) {
    const login = logins.loginOf(site); // none when an extra site's login was deleted meanwhile
    if (!login) return Promise.resolve({ gone: true });
    return logins.exclusive(login, () => checkoutNow(login.id, plan));
  }
  async function checkoutNow(id, plan) {
    let login = byId.get(id); // as the checkout before it left it
    if (!login) return { gone: true };
    if (login.supporter_until > Date.now() && login.stripe_customer_id) return { already: true };
    // after each wait on Stripe the login may have been deleted, and its id taken by a new login: this one's id and signup
    // time say it is still the same login, never the id alone
    const same = db.prepare('SELECT * FROM users WHERE id = ? AND created_at = ?');
    const stillHere = () => same.get(login.id, login.created_at);
    // one Stripe customer per login, made before checkout, so a second tab or a payment the webhook hasn't reported yet
    // finds the same customer: an open checkout is reused and a live subscription refuses another
    if (!login.stripe_customer_id) {
      const customer = await stripe.customers.create({ email: login.email, metadata: { user_id: String(login.id) } }, LOCKED_STRIPE_OPTIONS);
      // two requests at once: the first stored wins, the other customer is left unused; so is this one if the login is gone
      db.prepare("UPDATE users SET stripe_customer_id = ? WHERE id = ? AND created_at = ? AND stripe_customer_id = ''").run(customer.id, login.id, login.created_at);
      login = stillHere();
      if (!login) return { gone: true };
    }
    for await (const sub of stripe.subscriptions.list({ customer: login.stripe_customer_id, status: 'all', limit: 100 }, LOCKED_STRIPE_OPTIONS)) {
      if (LIVE.includes(sub.status)) return { already: true };
    }
    // the support page offers monthly, plus yearly while a yearly price is set; a choice that is not on offer takes the default price
    const price = (plans.find(({ key }) => key === plan) || plans[0]).price;
    const openIds = [];
    for await (const open of stripe.checkout.sessions.list({ customer: login.stripe_customer_id, status: 'open', limit: 100, expand: ['data.line_items'] }, LOCKED_STRIPE_OPTIONS)) {
      if (open.line_items?.data[0]?.price?.id === price) return { url: open.url };
      openIds.push(open.id);
    }
    // only after every page has no matching checkout, drop the other plans so the member can switch
    for (const id of openIds) await stripe.checkout.sessions.expire(id, {}, LOCKED_STRIPE_OPTIONS);
    if (!stillHere()) return { gone: true };
    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      line_items: [{ price, quantity: 1 }],
      client_reference_id: String(login.id),
      metadata: { login_nonce: nonceOf(login) },
      // flexible billing mode: Stripe's recommended default for predictable proration and invoices
      subscription_data: { metadata: { user_id: String(login.id) }, billing_mode: { type: 'flexible' } },
      customer: login.stripe_customer_id,
      success_url: `${cfg.BASE_URL}/dashboard/support?ok=${encodeURIComponent('Thank you! Your supporter perks switch on as soon as Stripe confirms the payment.')}`,
      cancel_url: `${cfg.BASE_URL}/dashboard/support`,
    }, LOCKED_STRIPE_OPTIONS);
    return { url: session.url };
  }

  // Stripe's Customer Portal (cancel, change the card, see receipts), or null for a login Stripe doesn't know yet
  async function portal(site) {
    const login = logins.loginOf(site);
    if (!login.stripe_customer_id) return null;
    return (await stripe.billingPortal.sessions.create({ customer: login.stripe_customer_id, return_url: `${cfg.BASE_URL}/dashboard/support` })).url;
  }

  // users.id was reused after a deletion before src/db.js made ids never reused, and Stripe retries events for days, so a session
  // must be proven to belong to this login.
  // Checkout stamps each session with a nonce derived from the login's id and signup time (keyed with the webhook secret), which
  // a reused id can never reproduce: no clocks compared. Sessions made before the nonce existed fall back to "made after the
  // login signed up". A mismatch is logged and ignored (Stripe still gets a 2xx), and a login keeps a customer it already has.
  const nonceOf = (login) => crypto.createHmac('sha256', webhookSecret).update(`${login.id}:${login.created_at}`).digest('hex').slice(0, 32);
  function sessionIsFor(login, session) {
    const stamped = session.metadata?.login_nonce;
    if (stamped) return stamped === nonceOf(login);
    return Number(session.created) >= Math.floor(login.created_at / 1000);
  }
  function bindCustomer(session) {
    const id = Number(session.client_reference_id) || 0;
    const login = db.prepare('SELECT id, created_at FROM users WHERE id = ? AND login_id IS NULL').get(id);
    if (!login) return;
    if (!sessionIsFor(login, session)) {
      console.error(`stripe checkout ${session.id || ''} is not this login's (${id}); customer not bound`);
      return;
    }
    db.prepare("UPDATE users SET stripe_customer_id = ? WHERE id = ? AND login_id IS NULL AND stripe_customer_id = ''").run(String(session.customer), id);
  }

  // A webhook call: throws BadSignature unless Stripe signed this raw body; any other throw means Stripe should retry.
  // Events arrive in two shapes: a classic endpoint embeds the object in the event, while an event destination sends
  // a thin event — no object inside, just its type (prefixed v1.) and a pointer at the object — which constructEvent
  // refuses and the SDK verifies as an event notification instead. Either way the object is fetched by id below.
  async function receive(rawBody, signature) {
    let event;
    try { event = stripe.webhooks.constructEvent(rawBody, signature || '', webhookSecret); }
    catch {
      let note;
      try { note = stripe.parseEventNotification(rawBody, signature || '', webhookSecret); } catch { throw new BadSignature('bad signature'); }
      event = { thin: true, type: note.type.replace(/^v1\./, ''), id: note.related_object?.id };
    }
    if (event.type === 'checkout.session.completed') {
      const o = event.thin ? (event.id ? await stripe.checkout.sessions.retrieve(event.id) : null) : event.data.object;
      if (o?.customer) bindCustomer(o);
    } else if (event.type.startsWith('customer.subscription.')) {
      const id = event.thin ? event.id : event.data.object.id;
      // the payload may be stale (Stripe can deliver or retry events out of order), so apply the subscription as it is now
      if (id) await apply(await stripe.subscriptions.retrieve(id));
    }
  }

  // a deleted login must stop paying: true once nothing bills it or can start to, false (never a throw) when Stripe can't be reached.
  // Call it holding the login (logins.exclusive) with the row read after taking it, so a checkout's new customer is seen
  async function cancel(site) {
    if (!logins.isLogin(site) || !site.stripe_customer_id) return true;
    try {
      // an open checkout left in another tab could still be paid after the login is gone
      for await (const open of stripe.checkout.sessions.list({ customer: site.stripe_customer_id, status: 'open', limit: 100 }, LOCKED_STRIPE_OPTIONS)) await stripe.checkout.sessions.expire(open.id, {}, LOCKED_STRIPE_OPTIONS);
      for await (const sub of stripe.subscriptions.list({ customer: site.stripe_customer_id, status: 'all' }, LOCKED_STRIPE_OPTIONS)) {
        if (!ENDED.includes(sub.status)) await stripe.subscriptions.cancel(sub.id, {}, LOCKED_STRIPE_OPTIONS);
      }
      return true;
    } catch (e) {
      console.error('stripe cancel failed:', e.message);
      return false;
    }
  }

  const pendingCheckouts = logins.busy; // for tests: logins with a checkout running or waiting
  return { offers, checkout, portal, receive, cancel, pendingCheckouts };
}

module.exports = { createBilling, BadSignature };
