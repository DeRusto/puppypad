const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const Database = require('better-sqlite3');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'puppypad-reports-'));
// A database from before reports had site_id: one Site still there, one deleted, and one deleted whose name a new
// Site claimed after the hold (it signed up at 2000, after the old owner's reports at 1000), one an older Site renamed
// into after the hold, and one whose report followed its own rename
const old = new Database(path.join(process.env.DATA_DIR, 'puppypad.db'));
old.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE, email TEXT NOT NULL UNIQUE, pw_hash TEXT NOT NULL,
  verified INTEGER NOT NULL DEFAULT 0, banned INTEGER NOT NULL DEFAULT 0, ban_reason TEXT, tagline TEXT NOT NULL DEFAULT '', hits INTEGER NOT NULL DEFAULT 0,
  signup_ip TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, renamed_at INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE reports (id INTEGER PRIMARY KEY, site TEXT NOT NULL, reason TEXT NOT NULL, details TEXT NOT NULL, reporter_email TEXT, ip TEXT,
  status TEXT NOT NULL DEFAULT 'open', created_at INTEGER NOT NULL);
  INSERT INTO users (id, username, email, pw_hash, verified, created_at, updated_at) VALUES (1, 'still-here', 's@x.test', 'h', 1, 0, 0);
  INSERT INTO users (id, username, email, pw_hash, verified, created_at, updated_at) VALUES (2, 'claimed-again', 'c@x.test', 'h', 1, 2000, 0);
  INSERT INTO reports (id, site, reason, details, created_at) VALUES (1, 'still-here', 'Spam', 'x', 1000);
  INSERT INTO reports (id, site, reason, details, created_at) VALUES (2, 'long-gone', 'Spam', 'x', 1000);
  INSERT INTO reports (id, site, reason, details, status, created_at) VALUES (3, 'long-gone', 'Spam', 'x', 'closed', 1000);
  INSERT INTO reports (id, site, reason, details, created_at) VALUES (4, 'claimed-again', 'Auto-flag', 'old owner', 1000);
  INSERT INTO reports (id, site, reason, details, created_at) VALUES (5, 'claimed-again', 'Spam', 'new owner', 3000);
  INSERT INTO users (id, username, email, pw_hash, verified, created_at, updated_at, renamed_at) VALUES (3, 'renamed-into', 'r@x.test', 'h', 1, 0, 0, ${1000 + 91 * 86400000});
  INSERT INTO reports (id, site, reason, details, created_at) VALUES (6, 'renamed-into', 'Spam', 'old owner', 1000);
  INSERT INTO users (id, username, email, pw_hash, verified, created_at, updated_at, renamed_at) VALUES (4, 'renamed-since', 'n@x.test', 'h', 1, 0, 0, 1500);
  INSERT INTO reports (id, site, reason, details, created_at) VALUES (7, 'renamed-since', 'Spam', 'moved along', 1000);`);
old.close();
const { db } = require('../src/db'); // starts the way the app does
const { PER_PAGE } = require('../src/util');
const { createReports } = require('../src/reports');

const mail = [];
const reports = createReports({
  cfg: { ABUSE_EMAIL: 'abuse@pad.test', SITE_NAME: 'Pad', BASE_URL: 'http://pad.test' },
  sendMail: async (...a) => { mail.push(a); return true; },
});
const rowsFor = (site) => db.prepare('SELECT * FROM reports WHERE site = ? ORDER BY id').all(site);
// the Site with that name, made if there is none
const site = (username) => {
  db.prepare("INSERT OR IGNORE INTO users (username, email, pw_hash, verified, created_at, updated_at) VALUES (?, ?, 'x', 1, 0, 0)").run(username, `${username}@x.test`);
  return db.prepare('SELECT * FROM users WHERE username = ?').get(username);
};
const addReport = (s, fields = {}) => db.prepare("INSERT INTO reports (site, site_id, reason, details, created_at) VALUES (?, ?, 'Spam', ?, 0)")
  .run(s.username, s.id, fields.details || 'x').lastInsertRowid;

test('startup ties old reports to their Site by id, and orphans open ones whose Site is gone or whose name was claimed again, by signup or rename', () => {
  const byId = (id) => db.prepare('SELECT site_id, status FROM reports WHERE id = ?').get(id);
  assert.deepEqual(byId(1), { site_id: 1, status: 'open' });
  assert.deepEqual(byId(2), { site_id: null, status: 'orphaned' });
  assert.deepEqual(byId(3), { site_id: null, status: 'closed' }); // closed history stays closed
  assert.deepEqual(byId(4), { site_id: null, status: 'orphaned' }); // filed before the new owner signed up
  assert.deepEqual(byId(5), { site_id: 2, status: 'open' });
  assert.deepEqual(byId(6), { site_id: null, status: 'orphaned' }); // a rename more than the hold after it: another owner's
  assert.deepEqual(byId(7), { site_id: 4, status: 'open' }); // the Site's own report, moved along by its rename
  db.prepare("UPDATE reports SET status = 'closed' WHERE id IN (1, 5, 7)").run();
});

test('file stores a visitor report with its reporter and mails abuse', async () => {
  mail.length = 0;
  await reports.file(site('filed'), { reason: 'Spam', details: 'buy pills', email: ' who@x.test ', ip: '203.0.113.5' });
  const [r] = rowsFor('filed');
  assert.equal(r.reason, 'Spam');
  assert.equal(r.details, 'buy pills');
  assert.equal(r.reporter_email, 'who@x.test');
  assert.equal(r.ip, '203.0.113.5');
  assert.equal(r.status, 'open');
  assert.equal(r.site_id, site('filed').id);
  assert.deepEqual(mail, [['abuse@pad.test', '[Pad] report: filed', 'Spam\n\nbuy pills\n\nReview: http://pad.test/admin']]);
});

test('file defaults the reason to Other and caps the reason and email', async () => {
  await reports.file(site('capped'), { details: 'x', email: 'e'.repeat(300), ip: '1.2.3.4' });
  await reports.file(site('capped'), { reason: 'r'.repeat(100), details: 'y', ip: '1.2.3.4' });
  const [a, b] = rowsFor('capped');
  assert.equal(a.reason, 'Other');
  assert.equal(a.reporter_email.length, 200);
  assert.equal(b.reason.length, 60);
  assert.equal(b.reporter_email, '');
});

test('autoFlag opens one Auto-flag per Site while it is open, mailing once', () => {
  mail.length = 0;
  reports.autoFlag(site('flagged'), 'login.html: password field');
  reports.autoFlag(site('flagged'), 'login2.html: password field');
  const flags = rowsFor('flagged');
  assert.equal(flags.length, 1);
  assert.equal(flags[0].reason, 'Auto-flag');
  assert.equal(flags[0].details, 'login.html: password field');
  assert.equal(flags[0].ip, null);
  assert.deepEqual(mail, [['abuse@pad.test', '[Pad] auto-flag: flagged', 'login.html: password field\n\nReview: http://pad.test/admin']]);
  // once it is closed, a new flag may open
  assert.ok(reports.close(flags[0].id));
  reports.autoFlag(site('flagged'), 'again.html: password field');
  assert.equal(rowsFor('flagged').filter((r) => r.status === 'open').length, 1);
});

test('autoFlag still opens a flag when the Site has another open report', () => {
  addReport(site('spammy'));
  reports.autoFlag(site('spammy'), 'p.html: password field');
  assert.equal(rowsFor('spammy').length, 2);
});

test('autoFlag opens a flag for a Site whose name an earlier Site with an open Auto-flag had', () => {
  const before = site('reused');
  reports.autoFlag(before, 'old.html: password field');
  reports.orphan([before]);
  db.prepare('DELETE FROM users WHERE id = ?').run(before.id);
  const after = site('reused');
  assert.notEqual(after.id, before.id);
  reports.autoFlag(after, 'new.html: password field');
  assert.deepEqual(rowsFor('reused').map((r) => [r.details, r.status, r.site_id]), [
    ['old.html: password field', 'orphaned', before.id],
    ['new.html: password field', 'open', after.id],
  ]);
});

test('orphan keeps the open reports of deleted Sites as history, out of the open queue', () => {
  const [a, b, other] = [site('orphan-a'), site('orphan-b'), site('orphan-other')];
  const closed = addReport(a);
  reports.close(closed);
  for (const s of [a, b, other]) addReport(s);
  reports.orphan([a, b]);
  assert.deepEqual(rowsFor('orphan-a').map((r) => r.status), ['closed', 'orphaned']);
  assert.deepEqual(rowsFor('orphan-b').map((r) => r.status), ['orphaned']);
  assert.deepEqual(rowsFor('orphan-other').map((r) => r.status), ['open']);
  assert.ok(!reports.open(1).rows.some((r) => r.site === 'orphan-a' || r.site === 'orphan-b'));
  db.prepare("UPDATE reports SET status = 'closed' WHERE site = 'orphan-other'").run();
});

test('open names each report\'s Site as it is now, and none for a report whose Site is gone', () => {
  const s = site('queue-live');
  addReport(s, { details: 'live' });
  db.prepare("INSERT INTO reports (site, reason, details, created_at) VALUES ('queue-gone', 'Spam', 'gone', 0)").run();
  const rows = reports.open(1).rows;
  assert.equal(rows.find((r) => r.details === 'live').live, 'queue-live');
  assert.equal(rows.find((r) => r.details === 'gone').live, null);
  db.prepare("UPDATE reports SET status = 'closed' WHERE site IN ('queue-live', 'queue-gone')").run();
});

test('close closes one open report and returns it; a missing or closed id gives null', () => {
  const id = addReport(site('closing'), { details: 'pills' });
  const r = reports.close(id);
  assert.equal(r.id, Number(id));
  assert.equal(r.site, 'closing');
  assert.equal(r.reason, 'Spam');
  assert.equal(r.details, 'pills');
  assert.equal(rowsFor('closing')[0].status, 'closed');
  assert.equal(reports.close(id), null);
  assert.equal(reports.close(999999), null);
  assert.equal(reports.close('junk'), null);
});

test('closeFor closes every report on a Site and no other', () => {
  for (const s of ['down', 'down', 'other']) addReport(site(s));
  reports.closeFor(site('down'));
  assert.deepEqual(rowsFor('down').map((r) => r.status), ['closed', 'closed']);
  assert.equal(rowsFor('other')[0].status, 'open');
});

test('rename moves a Site\'s reports to its new name, and not another Site\'s that once had that name', () => {
  const s = site('old-name');
  addReport(s);
  db.prepare("INSERT INTO reports (site, site_id, reason, details, status, created_at) VALUES ('old-name', NULL, 'Spam', 'earlier owner', 'orphaned', 0)").run();
  reports.rename(s, 'new-name');
  assert.deepEqual(rowsFor('old-name').map((r) => r.details), ['earlier owner']);
  assert.equal(rowsFor('new-name').length, 1);
});

test('sweep erases reporter IPs older than 90 days and keeps newer ones', () => {
  const add = (t) => db.prepare("INSERT INTO reports (site, reason, details, ip, created_at) VALUES ('swept', 'Spam', 'x', '10.0.0.1', ?)").run(t).lastInsertRowid;
  const old = add(Date.now() - 91 * 86400000);
  const recent = add(Date.now() - 89 * 86400000);
  reports.sweep();
  const ipOf = (id) => db.prepare('SELECT ip FROM reports WHERE id = ?').get(id).ip;
  assert.equal(ipOf(old), null);
  assert.equal(ipOf(recent), '10.0.0.1');
});

test('open pages the open reports newest first and counts them all', () => {
  db.prepare("UPDATE reports SET status = 'closed'").run();
  for (let i = 0; i < PER_PAGE + 2; i++) db.prepare("INSERT INTO reports (site, reason, details, created_at) VALUES ('paged', 'Spam', ?, 0)").run(String(i));
  const first = reports.open(1);
  assert.equal(first.count, PER_PAGE + 2);
  assert.equal(first.page, 1);
  assert.equal(first.pages, 2);
  assert.equal(first.rows.length, PER_PAGE);
  assert.equal(first.rows[0].details, String(PER_PAGE + 1));
  const second = reports.open('2');
  assert.deepEqual(second.rows.map((r) => r.details), ['1', '0']);
  assert.equal(reports.open(99).page, 2); // kept within the pages there are
  assert.equal(reports.open(undefined).page, 1);
});
