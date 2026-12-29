// Custom domains (GLOSSARY.md): a supporter's Site served at a hostname they own, while its subdomain 301s there.
// Claims live in custom_domains (src/db.js). A claim goes pending -> verified -> live <-> failing, or ended.
// Every check goes through `net`: txt(name) returns TXT strings or null when unavailable. addrs(name) returns
// { records, complete } for A and AAAA (CNAMEs followed). https(host) is true once Caddy answers an HTTPS request.
const crypto = require('crypto');
const { isIP } = require('net');
const url = require('url');
const { db } = require('./db');
const { DAY } = require('./util');

const HOUR = 3600000;
const PENDING_DAYS = 7; // a claim not live this long after it was added ends as expired
const FAILING_DAYS = 30; // a failing claim nobody fixes ends as abandoned
const GRACE_DAYS = 30; // a lapsed supporter's claims keep working this long
const MISSES = 3; // daily checks in a row that fail before a live claim is failing
const DNS_UNCHECKED = "we couldn't look up your DNS records just now"; // a retry with one record confirmed and the other lookup unavailable
const HTTPS_ERROR = "the certificate couldn't be issued; check for a CAA record that leaves out Let's Encrypt";
const HELD = ['verified', 'live', 'failing']; // one Site at a time holds a host in these (idx_domains_held in src/db.js)
const CERTIFIED = ['verified', 'live']; // Caddy may get a certificate, and nobody else may add the host
const RECHECKED = ['live', 'failing']; // the states the daily re-check covers
const inList = (states) => `(${states.map((s) => `'${s}'`).join(', ')})`; // for SQL; the states are ours, never input
const day = (t) => new Date(t).toISOString().slice(0, 10);

// { host } as stored, matched and shown (the A-label), or { err } saying why it's refused
function normalise(input, baseHost) {
  let h = String(input ?? '').trim().toLowerCase();
  if (h.endsWith('.')) h = h.slice(0, -1);
  const bad = { err: 'Type just the domain name, like example.com or www.example.com.' };
  if (!h || /[^\p{L}\p{N}.-]/u.test(h) || isIP(h)) return bad; // a scheme, port, path, *, space or IPv6 literal
  const a = url.domainToASCII(h); // also turns IPv4 spellings like 0x7f.1 into 127.0.0.1
  const labels = a.split('.');
  if (!a || isIP(a) || labels.length < 2 || a.length > 253 || labels.some((l) => !l || l.length > 63)) return bad;
  if (a === baseHost || a.endsWith(`.${baseHost}`)) return { err: `Addresses on ${baseHost} are ours already; pick a domain you own.` };
  return { host: a };
}

// cfg for the flag, base host and mail wording; logins (src/logins.js) for who supports; sendMail(to, subject, text)
function createDomains({ cfg, logins, sendMail, net }) {
  const on = () => cfg.CUSTOM_DOMAINS;
  const byId = db.prepare('SELECT * FROM custom_domains WHERE id = ?');
  const claimOf = (site) => db.prepare('SELECT * FROM custom_domains WHERE site_id = ?').get(site.id);
  const siteOf = (c) => db.prepare('SELECT * FROM users WHERE id = ?').get(c.site_id);
  const update = (c, fields) => db.prepare(`UPDATE custom_domains SET ${Object.keys(fields).map((k) => `${k} = @${k}`).join(', ')} WHERE id = @id`).run({ ...fields, id: c.id });
  const sub = (site) => cfg.subdomainHost(site.username);
  const mailTo = (c, subject, text) => {
    const site = siteOf(c);
    return sendMail(logins.loginOf(site).email, subject, `${text}\n\nYour domain settings: ${cfg.BASE_URL}/dashboard`);
  };
  const end = (c, reason, fields = {}) => update(c, { state: 'ended', end_reason: reason, ended_at: Date.now(), misses: 0, ...fields });

  // BASE_HOST's last non-empty lookup, for the dashboard's records table only. A lookup that fails or comes back empty
  // never replaces it, and never decides a claim: refreshBaseAddrs returns this lookup's answer, [] when unusable
  let baseAddrs = [];
  const refreshBaseAddrs = async () => {
    const found = await net.addrs(cfg.BASE_HOST).catch(() => null);
    if (!found?.complete) return [];
    if (found.records.length) baseAddrs = found.records;
    return found.records;
  };

  // when a login that stopped supporting loses its claims; 0 while it supports
  const graceEnd = (site) => {
    if (logins.isSupporter(site)) return 0;
    const c = claimOf(site);
    return logins.supporterUntil(logins.loginOf(site)) + GRACE_DAYS * DAY + (c ? c.grace_shift : 0);
  };

  // Add a claim: { claim } or { err }. A new proof each time, so adding a host again needs a new TXT record
  function add(site, input) {
    if (!on() || !logins.isSupporter(site)) return { err: 'Custom domains are for supporters.' };
    if (site.banned) return { err: 'A moderator took this site down, so it cannot add a domain.' };
    const existing = claimOf(site);
    if (existing && existing.state !== 'ended') return { err: `This site already has ${existing.host}. Remove it first.` };
    const { host, err } = normalise(input, cfg.BASE_HOST);
    if (err) return { err };
    if (db.prepare(`SELECT 1 FROM custom_domains WHERE host = ? AND state IN ${inList(CERTIFIED)}`).get(host)) return { err: `Another site already uses ${host}.` };
    const id = db.transaction(() => {
      db.prepare('DELETE FROM custom_domains WHERE site_id = ?').run(site.id); // an ended claim reserves nothing
      return db.prepare('INSERT INTO custom_domains (site_id, host, proof, created_at) VALUES (?, ?, ?, ?)').run(site.id, host, crypto.randomBytes(16).toString('hex'), Date.now()).lastInsertRowid;
    })();
    return { claim: byId.get(id) };
  }
  const remove = (site) => db.prepare('DELETE FROM custom_domains WHERE site_id = ?').run(site.id).changes > 0;

  // the two DNS proofs: the TXT with the claim's proof, and every address one of BASE_HOST's (at least one).
  // `mine` is this run's lookup of BASE_HOST (a manual check looks it up itself). With none, our own addresses are unknown.
  // A confirmed failure of either proof decides the check even if the other proof is unknown.
  async function checkDns(c, mine) {
    mine ??= await refreshBaseAddrs();
    const records = await net.txt(`_puppypad.${c.host}`);
    const txt = records === null ? null : records.includes(`puppypad-verify=${c.proof}`);
    const addrs = await net.addrs(c.host);
    const baseUnknown = !mine.length; // a CNAME to us can also come back empty during a base-host outage
    let points = null;
    let error = '';
    if (!baseUnknown) {
      const elsewhere = addrs.records.filter((a) => !mine.includes(a));
      if (elsewhere.length) {
        points = false;
        error = `${c.host} points at ${elsewhere.join(', ')}`;
      } else if (addrs.complete) {
        points = addrs.records.length > 0;
        if (!points) error = `${c.host} has no A or AAAA record`;
      }
    }
    if (txt === false) error = 'TXT record not found';
    return { txt, points, error, baseUnknown, deferred: !error && (txt === null || points === null) };
  }

  // Leave the last confirmed result in place for either proof we couldn't check.
  const dnsFields = ({ txt, points, error }, cur) => ({
    txt_ok: txt === null ? cur.txt_ok : +txt,
    addrs_ok: points === null ? cur.addrs_ok : +points,
    last_error: error,
  });

  // the HTTPS request that makes Caddy issue (or renew) the certificate; a verified claim goes live once it works
  async function goLive(c) {
    const ok = await net.https(c.host);
    const now = byId.get(c.id);
    if (!now || now.state !== 'verified') return; // removed or ended meanwhile
    update(c, ok ? { state: 'live', live_at: Date.now(), misses: 0, last_error: '', checked_at: Date.now() } : { last_error: HTTPS_ERROR, checked_at: Date.now() });
  }

  // the retry of a verified claim: its DNS proofs first, since Caddy may hold a cached certificate that passes without them.
  // A claim whose records are gone stays verified (its expiry deals with it).
  async function retryLive(c, mine) {
    const p = await checkDns(c, mine);
    const cur = byId.get(c.id);
    if (cur?.state !== 'verified') return;
    if (p.deferred) { // not judged, but a newly confirmed record is kept, and the rest is said to be unchecked
      const { txt_ok, addrs_ok } = dnsFields(p, cur);
      if (!(txt_ok && addrs_ok) || txt_ok !== cur.txt_ok || addrs_ok !== cur.addrs_ok) update(c, { txt_ok, addrs_ok, last_error: DNS_UNCHECKED }); // an old failure isn't evidence now
      return;
    }
    update(c, { ...dnsFields(p, cur), checked_at: Date.now() }); // DNS passing is recorded too, so a failed HTTPS try later isn't blamed on old DNS flags
    if (!p.error) await goLive(c);
  }

  // a pending claim: both proofs pass -> verified, taking over a failing holder; the first to verify wins
  async function verify(c, mine) {
    const p = await checkDns(c, mine);
    const cur = byId.get(c.id);
    if (cur?.state !== 'pending') return;
    if (p.deferred) {
      if (p.baseUnknown && p.txt) update(c, { txt_ok: 1, addrs_ok: 0, last_error: "we can't look up our own address right now, so we will check again soon", checked_at: Date.now() });
      return;
    }
    update(c, { ...dnsFields(p, cur), checked_at: Date.now() });
    if (p.error) return;
    const moved = db.transaction(() => {
      const holder = db.prepare(`SELECT * FROM custom_domains WHERE host = ? AND state IN ${inList(HELD)}`).get(c.host);
      if (holder && holder.state !== 'failing') { update(c, { last_error: `another site proved it owns ${c.host} first` }); return false; }
      if (holder) end(holder, 'moved');
      update(c, { state: 'verified', verified_at: Date.now(), last_error: '' });
      return holder || null;
    })();
    if (moved === false) return;
    if (moved) {
      mailTo(moved, `${moved.host} now shows another site`, `Another site proved it owns ${moved.host}, so it no longer shows your site. Your site is back at ${sub(siteOf(moved))}.`);
    }
    await goLive(c);
  }

  // a daily check of a live or failing claim: { c, error, httpsFailed } (no HTTPS request while DNS is wrong)
  async function recheck(c, mine) {
    const p = await checkDns(c, mine);
    if (p.deferred) return { c, deferred: true }; // not judged: no miss, no HTTPS request, no mail; due again next run
    if (p.error) return { c, txt: p.txt, points: p.points, error: p.error };
    if (RECHECKED.includes(byId.get(c.id)?.state)) update(c, { txt_ok: 1, addrs_ok: 1 }); // before the HTTPS request, so ask lets a failing claim get its certificate back
    const ok = await net.https(c.host);
    return { c, txt: true, points: true, error: ok ? '' : HTTPS_ERROR, httpsFailed: !ok };
  }
  function applyRecheck(r, { mail = true } = {}) {
    const { c, error, deferred } = r;
    const cur = byId.get(c.id);
    if (deferred || !cur || !RECHECKED.includes(cur.state)) return;
    const t = Date.now();
    if (!error) return update(c, { state: 'live', misses: 0, last_error: '', failing_since: 0, txt_ok: 1, addrs_ok: 1, checked_at: t });
    const misses = cur.misses + 1;
    const failing = cur.state === 'failing' || misses >= MISSES;
    update(c, { misses, ...dnsFields(r, cur), checked_at: t, ...(failing && cur.state === 'live' ? { state: 'failing', failing_since: t } : {}) });
    if (!mail) return;
    const site = siteOf(c);
    if (misses === 1 && cur.state === 'live') {
      mailTo(c, `Today's check of ${c.host} failed`, `${c.host} is still live, but today's check failed: ${error}. Leave both DNS records in place. After ${MISSES - 1} more failed daily checks in a row, visitors stop being sent there.`);
    } else if (failing && cur.state === 'live') {
      mailTo(c, `${c.host} stopped working`, `${c.host} failed ${MISSES} daily checks in a row (${error}), so your site is back at ${sub(site)}. Put the records back and press Check now. If nothing changes, we let go of ${c.host} on ${day(t + FAILING_DAYS * DAY)}, and another site could claim it before then.`);
    }
  }

  // Check now: { the claim after the check }. A verified claim retries HTTPS at most hourly (Let's Encrypt allows 5 failures an hour).
  // A live or failing claim that passes is live again; one that fails only shows why, since misses are the daily check's to count
  async function check(site) {
    const c = claimOf(site);
    if (!on() || !c) return c;
    if (c.state === 'pending') await verify(c);
    else if (c.state === 'verified' && c.checked_at < Date.now() - HOUR) await retryLive(c);
    else if (c.state === 'live' || c.state === 'failing') {
      const r = await recheck(c);
      if (r.deferred) return claimOf(site);
      if (!r.error) applyRecheck(r);
      else {
        const cur = byId.get(c.id);
        if (RECHECKED.includes(cur?.state)) update(c, dnsFields(r, cur));
      }
    }
    return claimOf(site);
  }

  // A moderator ends the claim; the member is told why. The claim, or null when there was none to end
  function detach(site, reason) {
    const c = claimOf(site);
    if (!c || c.state === 'ended') return null;
    end(c, 'moderator', { last_error: reason });
    mailTo(c, `A moderator removed ${c.host}`, `A moderator removed ${c.host} from ${site.username}: ${reason}. Your site is back at ${sub(site)}.`);
    return c;
  }

  // why a claim that never went live ends: a verified one whose last DNS check passed only lacked a certificate
  const expiryReason = (c) => {
    if (c.state !== 'verified') return 'expired';
    if (c.last_error === DNS_UNCHECKED) return 'dns_unchecked';
    return c.txt_ok && c.addrs_ok ? 'uncertified' : 'dns_failed';
  };

  // the hourly run: lapses, expiries, pending and verified claims, the day's re-checks, then abandonments
  let running = false; // a run still going when the next hour comes means that one is skipped
  async function housekeeping(t = Date.now()) {
    if (running) return;
    running = true;
    try { await run(t); } finally { running = false; }
  }
  async function run(t) {
    const ran = db.prepare("SELECT value FROM kv WHERE key = 'domains_run'").get()?.value || 0;
    db.prepare("INSERT INTO kv (key, value) VALUES ('domains_run', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(t);
    if (!on()) {
      // dormant: every clock stands still, so the time since the last run (the app down included) is added back
      const gap = ran ? t - ran : 0;
      if (gap > 0) {
        db.prepare("UPDATE custom_domains SET created_at = created_at + @gap, failing_since = CASE WHEN failing_since > 0 THEN failing_since + @gap ELSE 0 END, grace_shift = grace_shift + @gap WHERE state != 'ended'").run({ gap });
      }
      return;
    }
    const mine = await refreshBaseAddrs(); // this run's lookup: every judgment below uses it, or defers when it is empty
    const active = (where = '') => db.prepare(`SELECT * FROM custom_domains WHERE state != 'ended' ${where} ORDER BY id`).all();
    for (const c of active()) {
      const site = siteOf(c);
      if (logins.isSupporter(site)) { if (c.mailed || c.grace_shift) update(c, { mailed: '', grace_shift: 0 }); continue; }
      const until = logins.supporterUntil(logins.loginOf(site));
      const ends = graceEnd(site);
      if (t >= ends) {
        end(c, 'lapsed');
        mailTo(c, `${c.host} was removed`, `Your support ended ${GRACE_DAYS} days ago, so ${c.host} no longer shows ${site.username}. Your site is at ${sub(site)}. Supporters can add a domain again.`);
      } else if (t >= ends - 7 * DAY && c.mailed !== `soon:${until}`) {
        update(c, { mailed: `soon:${until}` });
        mailTo(c, `${c.host} stops working in a week`, `Your support ended, so ${c.host} stops showing ${site.username} on ${day(ends)}. Renew to keep it: ${cfg.BASE_URL}/dashboard/support`);
      } else if (!c.mailed.endsWith(`:${until}`)) {
        update(c, { mailed: `lapse:${until}` });
        mailTo(c, `${c.host} keeps working until ${day(ends)}`, `Your support ended. ${c.host} keeps working until ${day(ends)}, then your site goes back to ${sub(site)}. Renew to keep it: ${cfg.BASE_URL}/dashboard/support`);
      }
    }
    for (const c of active(`AND state IN ('pending', 'verified') AND created_at < ${t - PENDING_DAYS * DAY}`)) end(c, expiryReason(c));
    const verifiedNow = new Set(); // already had this run's HTTPS request
    for (const c of active("AND state = 'pending'")) { await verify(c, mine); verifiedNow.add(c.id); }
    for (const c of active("AND state = 'verified'")) if (!verifiedNow.has(c.id)) await retryLive(c, mine);
    // a day after its last check a claim is due; each run takes the longest-waiting 1/24th, so checks spread over the hours.
    // At least 10, so the outage guard below has enough to go on
    const checked = db.prepare(`SELECT COUNT(*) n FROM custom_domains WHERE state IN ${inList(RECHECKED)}`).get().n;
    const due = db.prepare(`SELECT * FROM custom_domains WHERE state IN ${inList(RECHECKED)} AND checked_at <= ? ORDER BY checked_at, id`).all(t - 23 * HOUR);
    const batch = Math.max(10, Math.ceil(checked / 24));
    const results = [];
    const uncheckedDue = new Set(due.map((c) => c.id));
    // Allow extra attempts for deferred claims without letting an outage hold up the rest of housekeeping.
    // Resume after a capped run so the same oldest deferred claims cannot starve later ones.
    const previous = db.prepare("SELECT value FROM kv WHERE key = 'domains_recheck_after'").get()?.value || 0;
    const start = due.findIndex((c) => c.id === previous) + 1;
    let recheckAfter = 0;
    let deferred = 0;
    for (let i = 0; i < due.length && results.length < batch; i++) {
      const c = due[(start + i) % due.length];
      uncheckedDue.delete(c.id);
      const r = await recheck(c, mine);
      if (!r.deferred) results.push(r);
      else if (++deferred >= 2 * batch) { recheckAfter = c.id; break; }
    }
    if (recheckAfter !== previous) db.prepare("INSERT INTO kv (key, value) VALUES ('domains_recheck_after', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(recheckAfter);
    const https = results.filter((r) => r.httpsFailed !== undefined);
    // every HTTPS request failing at once is us (Caddy down, or Let's Encrypt), not the members
    const outage = https.length >= 3 && https.every((r) => r.httpsFailed);
    for (const r of results) if (!(outage && r.httpsFailed)) applyRecheck(r, { mail: !outage }); // an outage run emails no member at all
    if (outage) {
      sendMail(cfg.ABUSE_EMAIL, `[${cfg.SITE_NAME}] custom domain HTTPS checks all failed`, `All ${https.length} HTTPS checks of custom domains failed in one run, so none counted against their members. Check that Caddy is up and can reach Let's Encrypt.`);
    }
    // after the re-checks, so one fixed by the deadline recovers
    for (const c of active(`AND state = 'failing' AND failing_since < ${t - FAILING_DAYS * DAY}`)) {
      if (uncheckedDue.has(c.id)) continue; // the batch left this due claim without its last recovery check
      end(c, 'abandoned');
      mailTo(c, `${c.host} was removed`, `${c.host} failed its checks for ${FAILING_DAYS} days, so we let go of it. Your site is at ${sub(siteOf(c))}. You can add it again.`);
    }
  }

  // lookups for serving, Caddy's ask and reports; all of them nothing while the flag is off
  const hostIn = (name, states, more = '') => {
    const { host } = normalise(name, cfg.BASE_HOST);
    return on() && host ? db.prepare(`SELECT c.*, u.username FROM custom_domains c JOIN users u ON u.id = c.site_id WHERE c.host = ? AND (c.state IN ${inList(states)}${more})`).get(host) : undefined;
  };
  // a failing claim whose last check found both records right still proves ownership, so it may get a certificate to recover
  const ask = (name) => !!hostIn(name, CERTIFIED, " OR (c.state = 'failing' AND c.txt_ok = 1 AND c.addrs_ok = 1)");
  const siteFor = (host) => hostIn(host, ['live'])?.username; // the Site a request to this host is served as
  const reportTarget = (host) => hostIn(host, HELD);
  // the hosts of these Sites' claims that are not ended: what deleting them stops
  const hostsOf = (sites) => sites.map(claimOf).filter((c) => c && c.state !== 'ended').map((c) => c.host);
  // for /admin: claims by state, and the failing ones with why
  const summary = () => ({
    counts: Object.fromEntries(db.prepare("SELECT state, COUNT(*) n FROM custom_domains WHERE state != 'ended' GROUP BY state").all().map((r) => [r.state, r.n])),
    failing: db.prepare("SELECT c.host, c.last_error, c.failing_since, u.username FROM custom_domains c JOIN users u ON u.id = c.site_id WHERE c.state = 'failing' ORDER BY c.failing_since LIMIT 100").all(),
  });
  // the live custom host of the Site with this name
  const liveHost = (name) => (on() ? db.prepare("SELECT c.host FROM custom_domains c JOIN users u ON u.id = c.site_id WHERE u.username = ? AND c.state = 'live'").get(String(name))?.host : undefined);

  return { claimOf, add, remove, check, detach, housekeeping, ask, siteFor, reportTarget, liveHost, graceEnd, hostsOf, summary, baseAddrs: () => baseAddrs, refreshBaseAddrs };
}

module.exports = { normalise, createDomains, PENDING_DAYS, FAILING_DAYS, GRACE_DAYS, MISSES, day };
