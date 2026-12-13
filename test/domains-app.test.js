// Custom domains through the app: serving, redirects, the dashboard, reports and /admin. The claim rules
// themselves are in test/domains.test.js.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'puppypad-domains-app-'));
process.env.BASE_URL = 'http://pad.test';
process.env.ADMIN_EMAILS = 'boss@example.com';
process.env.CUSTOM_DOMAINS = 'on';
delete process.env.STRIPE_SECRET_KEY;
delete process.env.SMTP_HOST;
delete process.env.TURNSTILE_SECRET_KEY;

const mail = [];
const log = console.log;
console.log = (...a) => { const s = a.join(' '); if (s.startsWith('[mail not configured]')) mail.push(s); else log(...a); };

const app = require('../src/server');
const { db } = require('../src/db');

const OURS = ['203.0.113.7', '2001:db8::7'];
const world = { txt: new Map(), addrs: new Map(), https: new Map() };
app.setDomainNet({
  txt: async (name) => world.txt.get(name) || [],
  addrs: async (name) => (name === 'pad.test' ? OURS : world.addrs.get(name) || []),
  https: async (host) => world.https.get(host) ?? true,
});
const point = (c) => { world.txt.set(`_puppypad.${c.host}`, [`puppypad-verify=${c.proof}`]); world.addrs.set(c.host, OURS); };

let ipN = 0;
const ip = () => `10.1.${(ipN >> 8) & 255}.${ipN++ & 255}`;
const req = (method, url, host = 'pad.test') => request(app)[method](url).set('Host', host).set('X-Forwarded-For', ip());
const lastLink = (kind) => mail.join('\n').match(new RegExp(`${kind}\\?token=([\\w-]+)`, 'g')).pop().split('=')[1];
test('with billing off signup stays free and there is no public Supporter offer', async () => {
  assert.equal((await req('get', '/support')).status, 404);
  assert.doesNotMatch((await req('get', '/')).text, /href="\/support"/);
  assert.doesNotMatch((await req('get', '/sitemap.xml')).text, /\/support</);
  assert.doesNotMatch((await req('get', '/signup?plan=annual')).text, /name="plan"/);
  const signup = await req('post', '/signup').type('form').send({
    username: 'billing-off', email: 'billing-off@example.com', password: 'longpassword1', agree: '1', plan: 'annual',
  });
  assert.equal(signup.status, 200);
  const verified = await req('get', `/verify?token=${lastLink('verify')}`);
  assert.equal(verified.headers.location, '/dashboard');
  const cookie = verified.headers['set-cookie'][0].split(';')[0];
  const dashboard = await req('get', '/dashboard').set('Cookie', cookie);
  const csrf = dashboard.text.match(/name="_csrf" value="([^"]+)"/)[1];
  assert.equal((await req('get', '/dashboard/support').set('Cookie', cookie)).headers.location, '/dashboard');
  assert.equal((await req('post', '/dashboard/support').set('Cookie', cookie).type('form').send({ _csrf: csrf, plan: 'annual' })).headers.location, '/dashboard');
});

const row = (name) => db.prepare('SELECT * FROM users WHERE username = ?').get(name);
async function member(username, { supporter = true } = {}) {
  await req('post', '/signup').type('form').send({ username, email: `${username}@example.com`, password: 'longpassword1', agree: '1' });
  const res = await req('get', `/verify?token=${lastLink('verify')}`);
  const cookie = res.headers['set-cookie'][0].split(';')[0];
  if (supporter) db.prepare('UPDATE users SET supporter_until = ? WHERE username = ?').run(Date.now() + 100 * 86400000, username);
  const dash = await req('get', '/dashboard').set('Cookie', cookie);
  return { cookie, csrf: dash.text.match(/name="_csrf" value="([^"]+)"/)[1], name: username };
}
// a Site serving at `host`, through the module the dashboard uses
async function liveAt(name, host) {
  const m = await member(name);
  const c = app.domains.add(row(name), host).claim;
  point(c);
  assert.equal((await app.domains.check(row(name))).state, 'live');
  return m;
}

test('tls-check answers 200 for a live claim and 404 for anything else', async () => {
  await liveAt('tlsdog', 'tls.example');
  assert.equal((await req('get', '/internal/tls-check?domain=tls.example', 'app')).status, 200);
  await member('pendog');
  app.domains.add(row('pendog'), 'pending.example');
  for (const d of ['pending.example', 'other.example','pad.test', 'tlsdog.pad.test', '203.0.113.7', '']) {
    assert.equal((await req('get', `/internal/tls-check?domain=${encodeURIComponent(d)}`, 'app')).status, 404, d);
  }
});

test('/internal/ in any other letter case is a 404 on every host, so the app is safe without Caddy', async () => {
  await liveAt('casedog', 'case.example');
  for (const host of ['pad.test', 'app', 'case.example']) {
    for (const p of ['/Internal/tls-check', '/INTERNAL/tls-check', '/iNtErNaL/shots/next']) {
      const res = await req('get', `${p}?domain=case.example`, host).set('x-shot-token', 'test-shot-token');
      assert.equal(res.status, 404, `${host} ${p}`);
    }
  }
  assert.equal((await req('get', '/internal/tls-check?domain=case.example', 'app')).status, 200);
});

test('the custom host serves its Site, and the subdomain 301s GET and HEAD there', async () => {
  await liveAt('rexden', 'www.rexden.example');
  const page = await req('get', '/', 'www.rexden.example');
  assert.equal(page.status, 200);
  assert.match(page.text, /rexden/);
  for (const method of ['get', 'head']) {
    const r = await req(method, '/pics/a.png?x=1', 'rexden.pad.test');
    assert.equal(r.status, 301);
    assert.equal(r.headers.location, 'https://www.rexden.example/pics/a.png?x=1');
    assert.match(r.headers['cache-control'], /max-age=86400/);
  }
  // other methods are served as before
  assert.equal((await req('post', '/_hw/guestbook', 'rexden.pad.test').type('form').send({ name: 'a', message: 'b' })).status, 302);
  // links everywhere name the custom host
  assert.match((await req('get', '/site/rexden')).text, /https:\/\/www\.rexden\.example/);
});

test('visits between a Site\'s two hosts are not referrals', async () => {
  await liveAt('refdog', 'ref.example');
  await req('get', '/', 'ref.example').set('Referer', 'http://refdog.pad.test/a.html');
  await req('get', '/', 'ref.example').set('Referer', 'https://elsewhere.example/');
  const id = row('refdog').id;
  assert.deepEqual(db.prepare('SELECT host FROM referrers WHERE user_id = ?').all(id).map((r) => r.host), ['elsewhere.example']);
});

test('a taken-down Site gives 410 on both hosts, and Caddy may still renew its certificate', async () => {
  await liveAt('downdog', 'down.example');
  db.prepare('UPDATE users SET banned = 1 WHERE username = ?').run('downdog');
  assert.equal((await req('get', '/', 'down.example')).status, 410);
  assert.equal((await req('get', '/', 'downdog.pad.test')).status, 410);
  assert.equal((await req('get', '/internal/tls-check?domain=down.example', 'app')).status, 200);
});

test('a failing host is an unknown host, and the subdomain serves again', async () => {
  await liveAt('faildog', 'fail.example');
  assert.match((await req('get', '/site/faildog')).text, /https:\/\/fail\.example/); // a Site's address is its custom host only while live
  db.prepare("UPDATE custom_domains SET state = 'failing' WHERE host = 'fail.example'").run();
  const profile = (await req('get', '/site/faildog')).text;
  assert.doesNotMatch(profile, /fail\.example/);
  assert.match(profile, /http:\/\/faildog\.pad\.test/);
  const r = await req('get', '/', 'fail.example');
  assert.equal(r.status, 404);
  assert.equal(r.text, 'Unknown host');
  assert.equal((await req('get', '/', 'faildog.pad.test')).status, 200);
});

test('a renamed Site keeps its domain, and the held old name 301s straight to it', async () => {
  const m = await liveAt('oldname', 'renamed.example');
  const r = await req('post', '/dashboard/rename').set('Cookie', m.cookie).type('form').send({ _csrf: m.csrf, username: 'newname', password: 'longpassword1' });
  assert.equal(r.status, 302);
  assert.equal((await req('get', '/', 'renamed.example')).status, 200);
  const old = await req('get', '/x.html', 'oldname.pad.test');
  assert.equal(old.status, 301);
  assert.equal(old.headers.location, 'https://renamed.example/x.html');
});

const post = (m, url, body = {}) => req('post', url).set('Cookie', m.cookie).type('form').send({ _csrf: m.csrf, ...body });
const dash = async (m) => (await req('get', '/dashboard').set('Cookie', m.cookie)).text;

test('on the dashboard a supporter adds a domain, sees the records, checks it and removes it', async () => {
  const m = await member('dashdog');
  assert.match(await dash(m), /<summary>Use your own domain<\/summary>/);
  assert.match((await post(m, '/dashboard/domain', { host: 'https://nope.example/' })).headers.location, /err=/);
  assert.equal((await post(m, '/dashboard/domain', { host: 'WWW.Dash.Example' })).status, 302);
  let page = await dash(m);
  assert.match(page, /Your domain: <code>www\.dash\.example<\/code> <b class="note">\[waiting for DNS\]<\/b>/);
  assert.match(page, /<details open><summary>Custom domain settings<\/summary>/);
  const c = app.domains.claimOf(row('dashdog'));
  assert.ok(page.includes(`puppypad-verify=${c.proof}`));
  assert.ok(page.includes('<code>_puppypad.www.dash.example</code>'));
  for (const a of OURS) assert.ok(page.includes(`<code>${a}</code>`), a);
  assert.match(page, /CNAME<\/td><td><code>www\.dash\.example<\/code><\/td><td><code>pad\.test<\/code>/);
  assert.match(page, /Your custom domain www\.dash\.example will stop working\./); // in the delete confirmation
  // Check now, with the records still missing, then in place
  await post(m, '/dashboard/domain/check');
  page = await dash(m);
  assert.match(page, /can.t find the TXT record yet/);
  // Found? is only the TXT record's; whether it points at us is one answer, whichever way was chosen
  assert.equal(page.match(/<b class="err">no<\/b>/g).length, 2);
  assert.match(page, /Points at us: <b class="err">no<\/b>/);
  point(c);
  await post(m, '/dashboard/domain/check');
  page = await dash(m);
  assert.match(page, /\[live\]/);
  assert.match(page, /is live\. Visitors to dashdog\.pad\.test are sent there/);
  assert.equal((await post(m, '/dashboard/domain/remove')).status, 302);
  assert.equal(app.domains.claimOf(row('dashdog')), undefined);
  assert.equal((await req('get', '/', 'www.dash.example')).status, 404);
});

test('a member who does not support gets no domain form, and cannot add one', async () => {
  const m = await member('freedog', { supporter: false });
  assert.doesNotMatch(await dash(m), /Use your own domain/);
  assert.match((await post(m, '/dashboard/domain', { host: 'free.example' })).headers.location, /supporters/);
  assert.equal(app.domains.claimOf(row('freedog')), undefined);
});

test('a taken-down site gets no domain form, and is told why', async () => {
  const m = await member('bandog');
  db.prepare('UPDATE users SET banned = 1 WHERE username = ?').run('bandog');
  const page = await dash(m);
  assert.doesNotMatch(page, /<form[^>]*action="\/dashboard\/domain"/);
  assert.match(page, /taken-down site can.t add a domain/);
});

test('in the grace a claim not working says when it is dropped, and support ended on its real date', async () => {
  const m = await member('gracedog');
  app.domains.add(row('gracedog'), 'grace.example');
  const ended = Date.now() - 2 * 86400000;
  db.prepare('UPDATE users SET supporter_until = ? WHERE username = ?').run(ended, 'gracedog');
  db.prepare('UPDATE custom_domains SET grace_shift = ? WHERE host = ?').run(10 * 86400000, 'grace.example'); // paused while the flag was off
  const day = (t) => new Date(t).toISOString().slice(0, 10);
  const page = await dash(m);
  assert.ok(page.includes(`Your support ended on ${day(ended)}.`));
  assert.doesNotMatch(page, /keeps working until/);
  assert.ok(page.includes(`is dropped on ${day(ended + 40 * 86400000)}`));
});

test('the dashboard says what happened to an ended claim', async () => {
  const m = await liveAt('enddog', 'end.example');
  app.domains.detach(row('enddog'), 'it hosted phishing');
  const page = await dash(m);
  assert.match(page, /A moderator removed <b>end\.example<\/b>: it hosted phishing\./);
  assert.match(page, /<summary>Use your own domain<\/summary>/); // and a new one can be added
});

test('the dashboard tells an expired pending claim to redo DNS, and an uncertified one to check CAA', async () => {
  const m = await liveAt('expdog', 'exp.example');
  db.prepare("UPDATE custom_domains SET state = 'ended', end_reason = 'expired', ended_at = ?").run(Date.now());
  assert.match(await dash(m), /<b>exp\.example<\/b> was never verified, so we dropped the claim/);
  db.prepare("UPDATE custom_domains SET end_reason = 'uncertified'").run();
  const page = await dash(m);
  assert.match(page, /<b>exp\.example<\/b>.*DNS checked out.*could not get a certificate.*CAA.*try again/s);
  assert.doesNotMatch(page, /never verified/);
});

test('a member whose support lapsed still sees why their domain ended', async () => {
  const m = await liveAt('lapsedog', 'lapse.example');
  db.prepare('UPDATE users SET supporter_until = ? WHERE username = ?').run(Date.now() - 31 * 86400000, 'lapsedog');
  await app.domains.housekeeping();
  const page = await dash(m);
  assert.match(page, /<b>lapse\.example<\/b> was removed on .* because support ended 30 days before/);
  assert.doesNotMatch(page, /<form[^>]*action="\/dashboard\/domain"/); // no form to add one while not supporting
});

test('a report by custom host or URL is filed against that Site', async () => {
  await liveAt('repdog', 'www.rep.example');
  const r = await req('post', '/report').type('form').send({ site: 'https://WWW.rep.example/bad.html', reason: 'Phishing', details: 'fake bank' });
  assert.equal(r.status, 200);
  const filed = db.prepare('SELECT * FROM reports ORDER BY id DESC').get();
  assert.equal(filed.site, 'repdog');
  assert.equal(filed.details, 'via www.rep.example: fake bank');
  // a report by custom host still needs the reporter's own words
  const empty = await req('post', '/report').type('form').send({ site: 'www.rep.example', reason: 'Phishing' });
  assert.equal(empty.status, 400);
  assert.match(empty.text, /Tell us what is wrong/);
  // a host nobody claims falls back to the first label
  assert.equal((await req('post', '/report').type('form').send({ site: 'nobody.example', details: 'x' })).status, 400);
  assert.equal((await req('post', '/report').type('form').send({ site: 'repdog.pad.test', details: 'y' })).status, 200);
});

// the one admin, made on first use
let bossOnce;
const admin = () => (bossOnce ??= member('boss', { supporter: false }).then((m) => { db.prepare("UPDATE users SET email = 'boss@example.com' WHERE username = 'boss'").run(); return m; }));

test('/admin finds sites by custom host, counts claims, and detaches a domain with a logged, mailed reason', async () => {
  const boss = await admin();
  await liveAt('admdog', 'adm.example');
  await liveAt('sickdog', 'sick.example');
  db.prepare("UPDATE custom_domains SET state = 'failing', last_error = 'TXT record not found' WHERE host = 'sick.example'").run();
  const page = (await req('get', '/admin?q=adm.example').set('Cookie', boss.cookie)).text;
  assert.match(page, /admdog/);
  assert.match(page, /adm\.example \(live\)/);
  assert.match(page, /Failing domains/);
  assert.match(page, /<table class="fit"><tr><th>Domain<\/th>/);
  assert.match(page, /sick\.example<br><small>sickdog<\/small><\/td><td>TXT record not found/);
  const r = await req('post', '/admin/ban').set('Cookie', boss.cookie).type('form').send({ _csrf: boss.csrf, site: 'admdog', action: 'detach', reason: 'phishing pages' });
  assert.equal(r.status, 200);
  assert.equal(app.domains.claimOf(row('admdog')).end_reason, 'moderator');
  const logged = db.prepare('SELECT * FROM admin_log ORDER BY id DESC').get();
  assert.equal(logged.action, 'detach domain');
  assert.equal(logged.site, 'admdog');
  assert.equal(logged.detail, 'adm.example: phishing pages');
  assert.match(mail.at(-1), /to=admdog@example\.com/);
  assert.match(mail.at(-1), /phishing pages/);
  assert.equal((await req('get', '/', 'adm.example')).status, 404);
  // nothing to detach
  assert.match((await req('post', '/admin/ban').set('Cookie', boss.cookie).type('form').send({ _csrf: boss.csrf, site: 'admdog', action: 'detach', reason: 'again' })).text, /no custom domain/i);
});

test('revoking a grant starts the 30-day grace now, not from the paid time', async () => {
  const boss = await admin();
  const m = await member('granted', { supporter: false });
  await post(boss, '/admin/supporter', { site: 'granted', days: '10' });
  const c = app.domains.add(row('granted'), 'grant.example').claim;
  point(c);
  assert.equal((await app.domains.check(row('granted'))).state, 'live');
  await post(boss, '/admin/supporter', { site: 'granted', days: '0' });
  await app.domains.housekeeping();
  assert.equal(app.domains.claimOf(row('granted')).state, 'live');
  const left = app.domains.graceEnd(row('granted')) - Date.now();
  assert.ok(left > 29 * 86400000 && left <= 30 * 86400000, `grace ends in ${left} ms`);
  const page = await dash(m);
  assert.match(page, /keeps working until/);
  assert.match(page, /<details open><summary>Custom domain settings<\/summary>/); // so the grace end and renew link show
});
