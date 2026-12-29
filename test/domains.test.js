const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// fresh data folder before the db loads
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'puppypad-domains-'));
const { db } = require('../src/db');
const { createLogins } = require('../src/logins');
const { createDomains, normalise } = require('../src/domains');

const DAY = 86400000;
const BASE = 'pad.test';

test('hostnames are trimmed, lowercased, lose one trailing dot and are stored as their A-label', () => {
  assert.equal(normalise(' WWW.Example.COM. ', BASE).host, 'www.example.com');
  assert.equal(normalise('example.com', BASE).host, 'example.com');
  assert.equal(normalise('bücher.example', BASE).host, 'xn--bcher-kva.example');
  assert.equal(normalise('xn--bcher-kva.example', BASE).host, 'xn--bcher-kva.example');
});

test('hostnames with a scheme, port, path or *, under the base domain, IPs, one label or too long are refused', () => {
  for (const bad of ['https://example.com', 'example.com:8080', 'example.com/page', '*.example.com', 'pad.test', 'www.pad.test', 'a.b.pad.test', 'PAD.TEST.',
    '192.0.2.1', '[2001:db8::1]', '2001:db8::1', 'localhost', 'example', '', '   ', 'example..com', `${'a'.repeat(64)}.com`, `${'a.'.repeat(126)}com`, 'example.com..', '.example.com', 'exa mple.com']) {
    assert.ok(normalise(bad, BASE).err, `${bad} should be refused`);
  }
  assert.ok(normalise(`${'a'.repeat(63)}.com`, BASE).host);
  assert.match(normalise('blog.pad.test', BASE).err, /pad\.test/);
});

// ---------- claims, with DNS and HTTPS stubbed ----------
const OURS = ['203.0.113.7', '2001:db8::7'];
const cfg = { CUSTOM_DOMAINS: true, BASE_HOST: BASE, BASE_URL: `http://${BASE}`, SITE_NAME: 'PuppyPad', ABUSE_EMAIL: `abuse@${BASE}`, ADMIN_EMAILS: new Set(), subdomainHost: (name) => `${name}.${BASE}` };
const logins = createLogins({ cfg, removeSite: () => {}, holdName: () => {} });
// what the world's DNS says, and whether an HTTPS request to a host gets through Caddy
const world = { txt: new Map(), addrs: new Map(), https: new Map(), baseLookup: 'ok' }; // baseLookup: 'ok', 'empty' (the resolver answers nothing) or 'throws'
const net = {
  txt: async (name) => world.txt.get(name) || [],
  addrs: async (name) => {
    if (name !== BASE) return { records: world.addrs.get(name) || [], complete: true };
    if (world.baseLookup === 'throws') throw new Error('resolver down');
    return { records: world.baseLookup === 'empty' ? [] : OURS, complete: true };
  },
  // a function stands in for Caddy, which only gets a certificate when tls-check approves
  https: async (host) => { const v = world.https.get(host); return typeof v === 'function' ? v(host) : v ?? true; },
};
const mail = [];
const sendMail = async (to, subject, text) => { mail.push({ to, subject, text }); return true; };
const domains = createDomains({ cfg, logins, sendMail, net });

let n = 0;
const site = (fields = {}) => {
  const name = `pup${++n}`;
  const f = { username: name, email: `${name}@x.test`, login_id: null, supporter_until: Date.now() + 100 * DAY, banned: 0, ...fields };
  const { lastInsertRowid } = db.prepare("INSERT INTO users (username, email, pw_hash, verified, banned, login_id, supporter_until, created_at, updated_at) VALUES (@username, @email, 'h', 1, @banned, @login_id, @supporter_until, 0, 0)").run(f);
  return db.prepare('SELECT * FROM users WHERE id = ?').get(lastInsertRowid);
};
let h = 0;
const newHost = () => `www.dog${++h}.example`;
// the member put both records in place
const point = (claim) => {
  world.txt.set(`_puppypad.${claim.host}`, [...(world.txt.get(`_puppypad.${claim.host}`) || []), `puppypad-verify=${claim.proof}`]);
  world.addrs.set(claim.host, OURS);
};
const claim = (s, host = newHost()) => { const r = domains.add(s, host); assert.ok(r.claim, r.err); return r.claim; };
const set = (c, fields) => db.prepare(`UPDATE custom_domains SET ${Object.keys(fields).map((k) => `${k} = @${k}`).join(', ')} WHERE id = @id`).run({ ...fields, id: c.id });
// a live claim, as Check now leaves it with both records right and Caddy answering
async function live(s = site(), host = newHost()) {
  const c = claim(s, host);
  point(c);
  assert.equal((await domains.check(s)).state, 'live');
  return { s, c: domains.claimOf(s) };
}
// the Site's row as it is now
const fresh = (s) => db.prepare('SELECT * FROM users WHERE id = ?').get(s.id);
// past the next daily re-check
const dueRecheck = (c) => set(c, { checked_at: Date.now() - DAY });

test('tls-check approves a host only while its claim is verified or live', async () => {
  const s = site();
  const c = claim(s);
  assert.equal(domains.ask(c.host), false); // pending
  point(c);
  world.https.set(c.host, false);
  assert.equal((await domains.check(s)).state, 'verified');
  assert.equal(domains.ask(c.host), true);
  assert.equal(domains.ask(c.host.toUpperCase()), true);
  world.https.set(c.host, true);
  await domains.housekeeping(); // the hourly retry of the HTTPS request
  assert.equal(domains.claimOf(s).state, 'live');
  assert.equal(domains.ask(c.host), true);
  for (const no of ['192.0.2.1', '2001:db8::7', BASE, `pup1.${BASE}`, `a.b.${BASE}`, 'unknown.example', '']) assert.equal(domains.ask(no), false, no);
  // the flag off: nothing is approved
  assert.equal(createDomains({ cfg: { ...cfg, CUSTOM_DOMAINS: false }, logins, sendMail, net }).ask(c.host), false);
});

// ---------- the verified retry re-checks DNS (#181) ----------
// a verified claim whose first HTTPS request failed, due for the hourly retry
async function verifiedAwaitingRetry() {
  const s = site();
  const c = claim(s);
  point(c);
  world.https.set(c.host, false);
  assert.equal((await domains.check(s)).state, 'verified');
  set(c, { checked_at: Date.now() - 2 * 3600e3 });
  return { s, c };
}

test('a verified claim whose records were removed does not go live on the hourly retry, even when Caddy has a cached certificate', async () => {
  const { s, c } = await verifiedAwaitingRetry();
  world.txt.delete(`_puppypad.${c.host}`);
  world.addrs.delete(c.host);
  world.https.set(c.host, true); // the cached certificate satisfies the handshake
  await domains.housekeeping();
  const after = domains.claimOf(s);
  assert.equal(after.state, 'verified');
  assert.equal(after.live_at, 0);
  assert.equal(after.last_error, 'TXT record not found');
  assert.equal(after.txt_ok, 0);
});

test('Check now on a verified claim whose address moved away stays verified and says where it points', async () => {
  const { s, c } = await verifiedAwaitingRetry();
  world.addrs.set(c.host, ['198.51.100.20']);
  world.https.set(c.host, true);
  const after = await domains.check(s);
  assert.equal(after.state, 'verified');
  assert.match(after.last_error, /points at 198\.51\.100\.20$/);
});

test('a verified claim with good DNS still goes live on the hourly retry', async () => {
  const { s, c } = await verifiedAwaitingRetry();
  world.https.set(c.host, true);
  await domains.housekeeping();
  assert.equal(domains.claimOf(s).state, 'live');
});

test('a failed BASE_HOST lookup does not stop or mark a verified claim, and it goes live once the lookup works', async () => {
  const { s, c } = await verifiedAwaitingRetry();
  world.https.set(c.host, true);
  world.baseLookup = 'throws';
  try {
    await domains.housekeeping();
    const during = domains.claimOf(s);
    assert.equal(during.state, 'verified');
    assert.doesNotMatch(during.last_error, /points at|no A or AAAA|TXT/);
  } finally { world.baseLookup = 'ok'; }
  await domains.housekeeping();
  assert.equal(domains.claimOf(s).state, 'live');
});

test('first verification goes live on one DNS lookup of the host, not two', async () => {
  const s = site();
  const c = claim(s);
  point(c);
  let lookups = 0;
  const counting = createDomains({ cfg, logins, sendMail, net: { ...net, addrs: async (name) => { if (name === c.host) lookups++; return net.addrs(name); } } });
  assert.equal((await counting.check(s)).state, 'live');
  assert.equal(lookups, 1);
});

test('a pending claim says which record is missing until both are right', async () => {
  const s = site();
  const c = claim(s);
  assert.equal((await domains.check(s)).last_error, 'TXT record not found');
  world.txt.set(`_puppypad.${c.host}`, [`puppypad-verify=${c.proof}`]);
  world.addrs.set(c.host, ['198.51.100.20', OURS[0]]);
  const after = await domains.check(s);
  assert.equal(after.state, 'pending');
  assert.equal(after.txt_ok, 1);
  assert.match(after.last_error, /points at 198\.51\.100\.20$/);
  world.addrs.set(c.host, OURS);
  assert.equal((await domains.housekeeping(), domains.claimOf(s).state), 'live'); // the hourly run checks pending claims too
});

test('three missed daily checks make a live claim failing, with an email at the first and the third; one pass makes it live', async () => {
  const { s, c } = await live();
  const sent = mail.length;
  world.addrs.set(c.host, ['198.51.100.20']);
  for (let i = 1; i <= 3; i++) {
    dueRecheck(c);
    await domains.housekeeping();
    assert.equal(domains.claimOf(s).misses, i);
    assert.equal(domains.claimOf(s).state, i < 3 ? 'live' : 'failing');
    assert.equal(domains.ask(c.host), i < 3);
  }
  assert.match(domains.claimOf(s).last_error, /points at 198\.51\.100\.20/);
  const mails = mail.slice(sent).filter((m) => m.to === s.email);
  assert.equal(mails.length, 2);
  assert.match(mails[0].text, /still live/);
  assert.match(mails[1].subject, /stopped working/);
  // checked today already: the next hourly run leaves it alone
  await domains.housekeeping();
  assert.equal(domains.claimOf(s).misses, 3);
  world.addrs.set(c.host, OURS);
  assert.equal((await domains.check(s)).state, 'live');
  assert.equal(domains.claimOf(s).misses, 0);
});

test('Check now on a live claim shows the result but counts no daily miss; a pass still brings a failing claim back', async () => {
  const { s, c } = await live();
  const sent = mail.length;
  const checked = domains.claimOf(s).checked_at;
  world.addrs.set(c.host, ['198.51.100.20']);
  for (let i = 0; i < 3; i++) await domains.check(s);
  assert.equal(domains.claimOf(s).state, 'live');
  assert.equal(domains.claimOf(s).misses, 0);
  assert.match(domains.claimOf(s).last_error, /points at 198\.51\.100\.20/);
  assert.equal(domains.claimOf(s).checked_at, checked); // the daily check still comes round
  assert.equal(mail.length, sent);
  set(c, { state: 'failing', misses: 3, failing_since: Date.now() });
  world.addrs.set(c.host, OURS);
  assert.equal((await domains.check(s)).state, 'live');
});

test('a verified claim that never got a certificate ends as uncertified after 7 days', async () => {
  const s = site();
  const c = claim(s);
  point(c);
  world.https.set(c.host, false);
  assert.equal((await domains.check(s)).state, 'verified');
  set(c, { created_at: Date.now() - 8 * DAY });
  await domains.housekeeping();
  assert.equal(domains.claimOf(s).state, 'ended');
  assert.equal(domains.claimOf(s).end_reason, 'uncertified');
  assert.equal(domains.ask(c.host), false);
});

test('a verified claim whose TXT record vanished before going live ends as dns_failed, not uncertified, keeping the failed check as its reason', async () => {
  const { s, c } = await verifiedAwaitingRetry();
  world.txt.delete(`_puppypad.${c.host}`);
  await domains.housekeeping(); // the hourly retry records the DNS failure
  assert.equal(domains.claimOf(s).last_error, 'TXT record not found');
  set(c, { created_at: Date.now() - 8 * DAY });
  await domains.housekeeping();
  const after = domains.claimOf(s);
  assert.equal(after.state, 'ended');
  assert.equal(after.end_reason, 'dns_failed');
  assert.equal(after.last_error, 'TXT record not found');
});

test('a verified claim whose DNS recovered but whose HTTPS keeps failing ends as uncertified, not dns_failed', async () => {
  const { s, c } = await verifiedAwaitingRetry();
  world.txt.delete(`_puppypad.${c.host}`);
  await domains.housekeeping(); // DNS failure recorded
  point(c); // records back
  set(c, { checked_at: Date.now() - 2 * 3600e3 });
  await domains.housekeeping(); // DNS passes, HTTPS still fails
  set(c, { created_at: Date.now() - 8 * DAY });
  await domains.housekeeping();
  assert.equal(domains.claimOf(s).end_reason, 'uncertified');
});

test('a verified claim whose TXT is back but whose address lookup is unavailable keeps the TXT pass and ends with a resolver reason, not a record to fix', async () => {
  const { s, c } = await verifiedAwaitingRetry();
  world.txt.delete(`_puppypad.${c.host}`);
  await domains.housekeeping();
  assert.equal(domains.claimOf(s).txt_ok, 0);
  point(c); // the TXT record is back
  world.baseLookup = 'empty'; // our own address can't be looked up, so the address check is deferred
  try {
    set(c, { checked_at: Date.now() - 2 * 3600e3 });
    await domains.housekeeping();
    assert.equal(domains.claimOf(s).txt_ok, 1); // the confirmed pass is saved though the claim stays verified
    assert.equal(domains.claimOf(s).state, 'verified');
    set(c, { created_at: Date.now() - 8 * DAY });
    await domains.housekeeping();
  } finally { world.baseLookup = 'ok'; }
  const after = domains.claimOf(s);
  assert.equal(after.end_reason, 'dns_unchecked');
  assert.doesNotMatch(after.last_error, /TXT record not found/);
});

test('a verified claim whose TXT failed earlier and whose TXT lookup is now unavailable ends with a resolver reason, not the stale TXT failure', async () => {
  const { s, c } = await verifiedAwaitingRetry();
  world.txt.delete(`_puppypad.${c.host}`);
  await domains.housekeeping(); // TXT failure recorded; addresses still pass
  assert.equal(domains.claimOf(s).txt_ok, 0);
  const saved = net.txt;
  net.txt = async () => null; // the TXT lookup is unavailable
  try {
    set(c, { checked_at: Date.now() - 2 * 3600e3 });
    await domains.housekeeping();
    set(c, { created_at: Date.now() - 8 * DAY });
    await domains.housekeeping();
  } finally { net.txt = saved; }
  assert.equal(domains.claimOf(s).end_reason, 'dns_unchecked');
});

test('a pending claim not live after 7 days expires; a failing one ends after 30 days', async () => {
  const s = site();
  const c = claim(s);
  set(c, { created_at: Date.now() - 8 * DAY });
  await domains.housekeeping();
  assert.equal(domains.claimOf(s).state, 'ended');
  assert.equal(domains.claimOf(s).end_reason, 'expired');
  assert.equal(domains.ask(c.host), false);
  // an ended row reserves nothing, and adding again replaces it with a new proof
  const again = claim(s, c.host);
  assert.notEqual(again.proof, c.proof);

  const f = await live();
  set(f.c, { state: 'failing', misses: 3, failing_since: Date.now() - 31 * DAY, checked_at: Date.now() });
  await domains.housekeeping();
  assert.equal(domains.claimOf(f.s).end_reason, 'abandoned');
  assert.match(mail.at(-1).subject, /was removed/);

  // one fixed in time for its last due check recovers instead
  const r = await live();
  set(r.c, { state: 'failing', misses: 3, failing_since: Date.now() - 31 * DAY, checked_at: Date.now() - DAY });
  await domains.housekeeping();
  assert.equal(domains.claimOf(r.s).state, 'live');
});

test('a pending claim that proves a failing host takes it over; the old member hears their site moved', async () => {
  const old = await live();
  set(old.c, { state: 'failing', misses: 3, failing_since: Date.now() });
  const s = site();
  const c = claim(s, old.c.host);
  world.txt.set(`_puppypad.${c.host}`, [`puppypad-verify=${c.proof}`]);
  assert.equal((await domains.check(s)).state, 'live');
  assert.equal(domains.claimOf(old.s).state, 'ended');
  assert.equal(domains.claimOf(old.s).end_reason, 'moved');
  assert.ok(mail.some((m) => m.to === old.s.email && /another site/i.test(m.text) && m.text.includes(`${old.s.username}.${BASE}`)));
  // nobody can add a host that is live on another site
  assert.match(domains.add(site(), c.host).err, /Another site/);
});

test('of two pending claims on one host, the first to verify wins', async () => {
  const host = newHost();
  const a = site();
  const b = site();
  const ca = claim(a, host);
  const cb = claim(b, host);
  point(ca);
  point(cb);
  assert.equal((await domains.check(b)).state, 'live');
  await domains.housekeeping();
  assert.equal(domains.claimOf(a).state, 'pending');
  assert.match(domains.claimOf(a).last_error, /another site/);
});

test('when every HTTPS check of a run fails, none counts: no member email, one to the abuse address', async () => {
  const all = [await live(), await live(), await live()];
  for (const { c } of all) { world.https.set(c.host, false); dueRecheck(c); }
  // and a DNS miss in that run counts, but its member isn't emailed either
  const dnsBroken = await live();
  world.addrs.set(dnsBroken.c.host, ['198.51.100.20']);
  dueRecheck(dnsBroken.c);
  const sent = mail.length;
  await domains.housekeeping();
  for (const { s } of all) assert.equal(domains.claimOf(s).misses, 0);
  assert.equal(domains.claimOf(dnsBroken.s).misses, 1);
  assert.deepEqual(mail.slice(sent).map((m) => m.to), [cfg.ABUSE_EMAIL]);
  world.addrs.set(dnsBroken.c.host, OURS);
  // one failing on its own is that member's miss
  for (const { c } of all) world.https.set(c.host, true);
  world.https.set(all[0].c.host, false);
  for (const { c } of all) dueRecheck(c);
  await domains.housekeeping();
  assert.equal(domains.claimOf(all[0].s).misses, 1);
  assert.match(domains.claimOf(all[0].s).last_error, /CAA/);
  assert.equal(domains.claimOf(all[1].s).misses, 0);
  world.https.set(all[0].c.host, true);
});

test('liveHost gives the custom host only while the claim is live', async () => {
  const { s, c } = await live();
  assert.equal(domains.liveHost(s.username), c.host);
  set(c, { state: 'failing' });
  assert.equal(domains.liveHost(s.username), undefined);
  set(c, { state: 'live' });
  assert.equal(createDomains({ cfg: { ...cfg, CUSTOM_DOMAINS: false }, logins, sendMail, net }).liveHost(s.username), undefined);
});

test('removing a domain frees it at once; a moderator detach ends it with the reason and an email', async () => {
  const { s, c } = await live();
  assert.equal(domains.remove(s), true);
  assert.equal(domains.claimOf(s), undefined);
  assert.ok(domains.add(site(), c.host).claim);
  const m = await live();
  assert.equal(domains.detach(m.s, 'phishing').host, m.c.host);
  assert.equal(domains.claimOf(m.s).end_reason, 'moderator');
  assert.equal(domains.claimOf(m.s).last_error, 'phishing');
  assert.ok(mail.at(-1).text.includes('phishing'));
  assert.equal(domains.detach(m.s, 'again'), null);
  // a deleted Site takes its claim with it, and the host is free at once
  const d = await live();
  db.prepare('DELETE FROM users WHERE id = ?').run(d.s.id);
  assert.equal(domains.ask(d.c.host), false);
  assert.ok(domains.add(site(), d.c.host).claim);
});

test('a lapsed supporter keeps their domains for 30 days, adds none, and loses them at the end', async () => {
  const login = site();
  const extra = site({ login_id: login.id });
  const { c } = await live(extra);
  const sent = mail.length;
  const until = Date.now() - DAY;
  db.prepare('UPDATE users SET supporter_until = ? WHERE id = ?').run(until, login.id);
  await domains.housekeeping();
  assert.equal(domains.claimOf(extra).state, 'live');
  assert.equal(domains.ask(c.host), true);
  assert.equal(domains.graceEnd(extra), until + 30 * DAY);
  assert.match(domains.add(fresh(login), newHost()).err, /supporters/);
  await domains.housekeeping(); // the lapse email goes once
  const mails = () => mail.slice(sent).filter((m) => m.to === login.email);
  assert.equal(mails().length, 1);
  assert.match(mails()[0].subject, /keeps working until/);
  // 7 days before the end
  db.prepare('UPDATE users SET supporter_until = ? WHERE id = ?').run(Date.now() - 24 * DAY, login.id);
  await domains.housekeeping();
  await domains.housekeeping();
  assert.match(mails().at(-1).subject, /in a week/);
  assert.equal(mails().length, 2); // once
  // day 30
  db.prepare('UPDATE users SET supporter_until = ? WHERE id = ?').run(Date.now() - 30 * DAY - 1000, login.id);
  await domains.housekeeping();
  assert.equal(domains.claimOf(extra).end_reason, 'lapsed');
  assert.match(mails().at(-1).subject, /was removed/);
});

test('support back within the grace changes nothing', async () => {
  const { s, c } = await live();
  db.prepare('UPDATE users SET supporter_until = ? WHERE id = ?').run(Date.now() - 10 * DAY, s.id);
  await domains.housekeeping();
  assert.ok(domains.graceEnd(fresh(s)) > Date.now());
  db.prepare('UPDATE users SET supporter_until = ? WHERE id = ?').run(Date.now() + 30 * DAY, s.id);
  await domains.housekeeping();
  assert.equal(domains.graceEnd(fresh(s)), 0);
  assert.equal(domains.claimOf(s).state, 'live');
  assert.equal(domains.claimOf(s).mailed, '');
  assert.equal(domains.liveHost(s.username), c.host);
});

test('daily re-checks spread over the hourly runs: each run takes the longest-unchecked ten (with fewer than 240 claims)', async () => {
  const many = [];
  for (let i = 0; i < 12; i++) many.push(await live());
  db.prepare("UPDATE custom_domains SET checked_at = ? WHERE state IN ('live', 'failing')").run(Date.now());
  many.forEach(({ c }, i) => set(c, { checked_at: Date.now() - (40 - i) * 3600000 })); // all due, the first oldest
  await domains.housekeeping();
  const done = () => many.filter(({ s }) => domains.claimOf(s).checked_at > Date.now() - 60000).map((m) => many.indexOf(m));
  assert.deepEqual(done(), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  await domains.housekeeping();
  assert.equal(done().length, 12);
});

test('while the flag is off, claims sleep: no checks, and their clocks stand still', async () => {
  const s = site();
  const c = claim(s);
  point(c);
  const off = createDomains({ cfg: { ...cfg, CUSTOM_DOMAINS: false }, logins, sendMail, net });
  const t = Date.now() + 1000;
  await off.housekeeping(t);
  const before = off.claimOf(s).created_at;
  await off.housekeeping(t + 5 * DAY);
  assert.equal(off.claimOf(s).state, 'pending');
  assert.equal(off.claimOf(s).created_at, before + 5 * DAY);
  // the app restarting while dormant: the time it was down stands still too
  const restarted = createDomains({ cfg: { ...cfg, CUSTOM_DOMAINS: false }, logins, sendMail, net });
  await restarted.housekeeping(t + 7 * DAY);
  assert.equal(off.claimOf(s).created_at, before + 7 * DAY);
  assert.equal(off.add(site(), newHost()).err, 'Custom domains are for supporters.');
});

test('a check that finishes after its claim was replaced never verifies the new host', async () => {
  const s = site();
  const old = claim(s);
  point(old);
  let release;
  const gate = new Promise((r) => { release = r; });
  const txt = net.txt;
  net.txt = async (name) => { await gate; return txt(name); };
  const checking = domains.check(s);
  domains.remove(s);
  const fresh = claim(s); // may get the removed claim's id back
  net.txt = txt;
  release();
  await checking;
  assert.equal(domains.claimOf(s).id, fresh.id);
  assert.equal(domains.claimOf(s).state, 'pending');
  assert.equal(domains.ask(fresh.host), false);
});

test('a failing claim whose records are right again can get a certificate, so Check now brings it back', async () => {
  const { s, c } = await live();
  set(c, { state: 'failing', misses: 3, failing_since: Date.now(), txt_ok: 0, addrs_ok: 0 });
  assert.equal(domains.ask(c.host), false); // records not shown right yet
  world.https.set(c.host, (host) => domains.ask(host)); // the certificate is gone; Caddy asks before getting a new one
  assert.equal((await domains.check(s)).state, 'live');
  world.https.delete(c.host);
});

test('an hourly run that starts while the last is still going is skipped', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  let refreshes = 0;
  const slow = createDomains({ cfg, logins, sendMail, net: { ...net, addrs: async (name) => { if (name === BASE) { refreshes++; await gate; } return net.addrs(name); } } });
  const first = slow.housekeeping();
  await slow.housekeeping();
  assert.equal(refreshes, 1);
  release();
  await first;
  await slow.housekeeping();
  assert.equal(refreshes, 2);
});

// ---------- BASE_HOST lookup failures (#180) ----------
// a lookup of our own addresses that fails says nothing about the member's DNS
const baseOutage = async (how, fn) => { world.baseLookup = how; try { await fn(); } finally { world.baseLookup = 'ok'; } };

for (const how of ['empty', 'throws']) {
  test(`a healthy live claim is not missed, mailed or stopped by a ${how} BASE_HOST lookup, and the last-known addresses stay`, async () => {
    const { s, c } = await live();
    await domains.refreshBaseAddrs();
    dueRecheck(c);
    const due = domains.claimOf(s).checked_at;
    const sent = mail.length;
    await baseOutage(how, () => domains.housekeeping());
    const now = domains.claimOf(s);
    assert.equal(now.state, 'live');
    assert.equal(now.misses, 0);
    assert.equal(now.last_error, '');
    assert.equal(mail.length, sent);
    assert.equal(domains.siteFor(c.host), s.username);
    assert.deepEqual(domains.baseAddrs(), OURS);
    assert.equal(now.checked_at, due); // not judged, so still due for the next run
  });

  test(`with no cached addresses, a ${how} BASE_HOST lookup leaves live claims alone in the daily run and in Check now`, async () => {
    const { s, c } = await live();
    const cold = createDomains({ cfg, logins, sendMail, net });
    dueRecheck(c);
    const sent = mail.length;
    await baseOutage(how, async () => {
      await cold.housekeeping();
      assert.equal((await cold.check(s)).state, 'live');
    });
    const now = domains.claimOf(s);
    assert.equal(now.misses, 0);
    assert.equal(now.last_error, '');
    assert.equal(now.addrs_ok, 1);
    assert.equal(mail.length, sent);
    assert.deepEqual(cold.baseAddrs(), []);
  });

  test(`a ${how} BASE_HOST lookup does not verify a pending claim, in the daily run or Check now; it verifies once the lookup works`, async () => {
    const s = site();
    const c = claim(s);
    point(c);
    const cold = createDomains({ cfg, logins, sendMail, net });
    await baseOutage(how, async () => {
      assert.equal((await cold.check(s)).state, 'pending');
      await cold.housekeeping();
    });
    assert.equal(domains.claimOf(s).state, 'pending');
    assert.equal(domains.siteFor(c.host), undefined);
    assert.equal(domains.ask(c.host), false);
    assert.equal((await cold.check(s)).state, 'live');
  });
}

test('a missing TXT record still counts as a miss while the BASE_HOST lookup fails', async () => {
  const { s, c } = await live();
  world.txt.set(`_puppypad.${c.host}`, []);
  dueRecheck(c);
  await baseOutage('empty', () => domains.housekeeping());
  assert.equal(domains.claimOf(s).misses, 1);
  assert.match(domains.claimOf(s).last_error, /TXT/);
  world.txt.set(`_puppypad.${c.host}`, [`puppypad-verify=${c.proof}`]);
});

test('after the outage a lookup that works judges a claim pointing elsewhere as before', async () => {
  const { s, c } = await live();
  world.addrs.set(c.host, ['198.51.100.20']);
  dueRecheck(c);
  await baseOutage('empty', () => domains.housekeeping());
  assert.equal(domains.claimOf(s).misses, 0);
  await domains.housekeeping(); // the lookup works again; the claim was never judged, so it is still due
  assert.equal(domains.claimOf(s).misses, 1);
  assert.match(domains.claimOf(s).last_error, /198\.51\.100\.20/);
  world.addrs.set(c.host, OURS);
});

test('a claim whose host answers no addresses is not missed while the BASE_HOST lookup fails (a CNAME to us that cannot resolve)', async () => {
  const { s, c } = await live();
  world.addrs.set(c.host, []);
  dueRecheck(c);
  await baseOutage('empty', () => domains.housekeeping());
  assert.equal(domains.claimOf(s).misses, 0);
  assert.equal(domains.claimOf(s).last_error, '');
  await domains.housekeeping(); // lookups work: no record is a real miss again
  assert.equal(domains.claimOf(s).misses, 1);
  assert.match(domains.claimOf(s).last_error, /no A or AAAA/);
  world.addrs.set(c.host, OURS);
});

test('claims waiting out a BASE_HOST failure do not crowd a missing TXT out of the daily batch', async () => {
  const waiting = [];
  for (let i = 0; i < 11; i++) waiting.push(await live());
  const broken = await live();
  world.txt.set(`_puppypad.${broken.c.host}`, []);
  for (const { c } of waiting) set(c, { checked_at: Date.now() - 3 * DAY });
  set(broken.c, { checked_at: Date.now() - DAY });
  await baseOutage('empty', () => domains.housekeeping());
  assert.equal(domains.claimOf(broken.s).misses, 1);
  for (const { s } of waiting) assert.equal(domains.claimOf(s).misses, 0);
  world.txt.set(`_puppypad.${broken.c.host}`, [`puppypad-verify=${broken.c.proof}`]);
});

test('deferred daily checks are bounded and later due claims get a turn even after restart', async () => {
  const waiting = [];
  for (let i = 0; i < 25; i++) waiting.push(await live());
  const broken = await live();
  db.prepare("UPDATE custom_domains SET checked_at = ? WHERE state IN ('live', 'failing')").run(Date.now());
  waiting.forEach(({ c }, i) => set(c, { checked_at: Date.now() - 3 * DAY + i }));
  dueRecheck(broken.c);
  const before = waiting.map(({ s }) => domains.claimOf(s).checked_at);
  const names = new Set([...waiting, broken].map(({ c }) => `_puppypad.${c.host}`));
  const calls = [];
  const counting = () => createDomains({ cfg, logins, sendMail, net: { ...net, txt: async (name) => {
    if (names.has(name)) calls.push(name);
    return net.txt(name);
  } } });
  world.txt.set(`_puppypad.${broken.c.host}`, []);
  try {
    await baseOutage('empty', async () => {
      await counting().housekeeping();
      assert.equal(calls.length, 20);
      assert.equal(domains.claimOf(broken.s).misses, 0);
      assert.deepEqual(waiting.map(({ s }) => domains.claimOf(s).checked_at), before);
      const firstRun = new Set(calls);
      calls.length = 0;
      await counting().housekeeping();
      assert.equal(domains.claimOf(broken.s).misses, 1);
      assert.equal(calls.length, 21);
      assert.equal(new Set(calls).size, calls.length);
      assert.equal(new Set([...firstRun, ...calls]).size, names.size);
      assert.deepEqual(waiting.map(({ s }) => domains.claimOf(s).checked_at), before);
      for (const { s } of waiting) assert.equal(domains.claimOf(s).misses, 0);
    });
  } finally { point(broken.c); }
});

test('an expired failing claim skipped by the deferred cap gets its last due check before abandonment', async () => {
  const waiting = [];
  for (let i = 0; i < 20; i++) waiting.push(await live());
  const repaired = await live();
  const broken = await live();
  db.prepare("UPDATE custom_domains SET checked_at = ? WHERE state IN ('live', 'failing')").run(Date.now());
  waiting.forEach(({ c }, i) => set(c, { checked_at: Date.now() - 3 * DAY + i }));
  for (const { c } of [repaired, broken]) {
    set(c, { state: 'failing', misses: 3, failing_since: Date.now() - 31 * DAY, checked_at: Date.now() - DAY });
  }
  world.txt.set(`_puppypad.${broken.c.host}`, []);
  const unavailable = new Set(waiting.map(({ c }) => `_puppypad.${c.host}`));
  const attempted = [];
  const counting = createDomains({ cfg, logins, sendMail, net: { ...net, txt: async (name) => {
    attempted.push(name);
    return unavailable.has(name) ? null : net.txt(name);
  } } });
  const sent = mail.length;
  try {
    await counting.housekeeping();
    assert.equal(attempted.filter((name) => unavailable.has(name)).length, 20);
    assert.ok(!attempted.includes(`_puppypad.${repaired.c.host}`));
    assert.ok(!attempted.includes(`_puppypad.${broken.c.host}`));
    assert.equal(domains.claimOf(repaired.s).state, 'failing');
    assert.equal(domains.claimOf(broken.s).state, 'failing');
    assert.ok(!mail.slice(sent).some((m) => [repaired.s.email, broken.s.email].includes(m.to)));
    await counting.housekeeping();
    assert.equal(domains.claimOf(repaired.s).state, 'live');
    assert.equal(domains.claimOf(repaired.s).misses, 0);
    assert.equal(domains.claimOf(broken.s).state, 'ended');
    assert.equal(domains.claimOf(broken.s).end_reason, 'abandoned');
    assert.ok(mail.slice(sent).some((m) => m.to === broken.s.email && /was removed/.test(m.subject)));
  } finally { point(broken.c); }
});
