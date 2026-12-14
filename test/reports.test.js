const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const Database = require('better-sqlite3');
const { execFileSync } = require('child_process');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'puppypad-reports-'));
const DAY = 86400000;
const filedAt = 10 * DAY;

// The relevant tables as started by 6350cc7, before the reports table had site_id.
function makeLegacyReports(dir) {
  const old = new Database(path.join(dir, 'puppypad.db'));
  old.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE, email TEXT NOT NULL UNIQUE, pw_hash TEXT NOT NULL,
  verified INTEGER NOT NULL DEFAULT 0, banned INTEGER NOT NULL DEFAULT 0, ban_reason TEXT, tagline TEXT NOT NULL DEFAULT '', hits INTEGER NOT NULL DEFAULT 0,
  signup_ip TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, renamed_at INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE reports (id INTEGER PRIMARY KEY, site TEXT NOT NULL, reason TEXT NOT NULL, details TEXT NOT NULL, reporter_email TEXT, ip TEXT,
  status TEXT NOT NULL DEFAULT 'open', created_at INTEGER NOT NULL);
  CREATE TABLE released_names (name TEXT PRIMARY KEY, released_at INTEGER NOT NULL, user_id INTEGER REFERENCES users(id) ON DELETE SET NULL);
  INSERT INTO users (id, username, email, pw_hash, verified, created_at, updated_at) VALUES
    (1, 'still-here', 's@x.test', 'h', 1, 0, 0),
    (2, 'claimed-again', 'c@x.test', 'h', 1, ${filedAt + 91 * DAY}, 0),
    (3, 'expired-signup', 'expired@x.test', 'h', 0, 0, 0),
    (4, 'older-site', 'r@x.test', 'h', 1, 0, 0),
    (5, 'flagged-before', 'n@x.test', 'h', 1, 0, 0);
  INSERT INTO reports (id, site, reason, details, status, created_at) VALUES
    (1, 'still-here', 'Spam', 'never renamed', 'open', ${filedAt}),
    (2, 'deleted', 'Spam', 'only a hold remains', 'open', ${filedAt}),
    (3, 'deleted', 'Spam', 'closed history', 'closed', ${filedAt}),
    (4, 'claimed-again', 'Auto-flag', 'old owner', 'open', ${filedAt}),
    (5, 'claimed-again', 'Spam', 'new owner', 'open', ${filedAt + 92 * DAY}),
    (6, 'expired-signup', 'Spam', 'unverified signup', 'open', ${filedAt}),
    (7, 'flagged-before', 'Auto-flag', 'moved along', 'open', ${filedAt}),
    (8, 'name-no-longer-present', 'Spam', 'no remaining evidence', 'open', ${filedAt});
  INSERT INTO released_names VALUES ('deleted', ${filedAt + DAY}, NULL);
  DELETE FROM users WHERE id = 3;
  UPDATE users SET username = 'expired-signup', renamed_at = ${filedAt + 4 * DAY} WHERE id = 4;
  INSERT INTO released_names VALUES ('older-site', ${filedAt + 4 * DAY}, 4);
  UPDATE users SET username = 'flagged-after', renamed_at = ${filedAt + 100 * DAY} WHERE id = 5;
  INSERT INTO released_names VALUES ('flagged-before', ${filedAt + 100 * DAY}, 5);
  UPDATE reports SET site = 'flagged-after' WHERE site = 'flagged-before';`);
  old.close();
}
makeLegacyReports(process.env.DATA_DIR);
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

const reportState = (id) => db.prepare('SELECT site_id, status FROM reports WHERE id = ?').get(id);

test('startup leaves the expired signup report open without linking it to the older Site that took the name', () => {
  assert.deepEqual(reportState(6), { site_id: null, status: 'open' });
  assert.equal(reports.open(1).rows.find((r) => r.id === 6).live, null);
});

test('startup keeps a 100-day-old Auto-flag open after the legacy rename moved it', () => {
  assert.deepEqual(reportState(7), { site_id: null, status: 'open' });
  const row = reports.open(1).rows.find((r) => r.id === 7);
  assert.equal(row.site, 'flagged-after');
  assert.equal(row.live, null);
});

test('startup assigns reports backed by timestamps and keeps a normal 90-day reclaim orphaned', () => {
  const byId = reportState;
  assert.deepEqual(byId(1), { site_id: 1, status: 'open' });
  assert.deepEqual(byId(2), { site_id: null, status: 'open' });
  assert.deepEqual(byId(3), { site_id: null, status: 'closed' }); // closed history stays closed
  assert.deepEqual(byId(4), { site_id: null, status: 'orphaned' }); // filed before the new owner signed up
  assert.deepEqual(byId(5), { site_id: 2, status: 'open' });
  assert.deepEqual(byId(8), { site_id: null, status: 'open' });
});

test('startup reopens uncertain prior orphans, preserves deletion history, and is unchanged on a second start', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'puppypad-repair-reports-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  makeLegacyReports(dir);
  const prior = new Database(path.join(dir, 'puppypad.db'));
  prior.exec(`ALTER TABLE reports ADD COLUMN site_id INTEGER;
    UPDATE reports SET status = 'orphaned' WHERE id IN (2, 4, 7, 8);
    INSERT INTO reports (id, site, site_id, reason, details, status, created_at)
      VALUES (9, 'known-deleted', 19, 'Spam', 'orphaned on deletion', 'orphaned', 0);
    INSERT INTO reports (id, site, reason, details, status, created_at)
      VALUES (10, 'released-again', 'Auto-flag', 'prior orphan whose Site may have renamed again', 'orphaned', ${filedAt});
    INSERT INTO released_names VALUES ('released-again', ${filedAt + 120 * DAY}, 5);
    INSERT INTO users (id, username, email, pw_hash, verified, created_at, updated_at)
      VALUES (6, 'released-again', 'another@x.test', 'h', 1, ${filedAt + 211 * DAY}, 0);`);
  prior.close();
  const start = () => JSON.parse(execFileSync(process.execPath, ['-e', `
    const { db } = require('./src/db');
    const queue = require('./src/reports').createReports().open(1);
    console.log(JSON.stringify({
      queue: queue.rows.map(({ id, site_id, live }) => [id, site_id, live]),
      orphans: db.prepare("SELECT id FROM reports WHERE status = 'orphaned' ORDER BY id").pluck().all(),
      writes: db.prepare('SELECT total_changes()').pluck().get()
    }));
  `], { cwd: path.join(__dirname, '..'), env: { ...process.env, DATA_DIR: dir } }));

  const first = start();
  assert.deepEqual(first.queue, [
    [10, null, null], [8, null, null], [7, null, null], [6, null, null], [5, 2, 'claimed-again'], [2, null, null], [1, 1, 'still-here'],
  ]);
  assert.deepEqual(first.orphans, [4, 9]);
  assert.deepEqual(start(), { ...first, writes: 0 });
});

test('unassigned reports can be closed without closing other reports', () => {
  assert.equal(reports.close(6).site, 'expired-signup');
  assert.equal(reports.open(1).rows.some((r) => r.id === 6), false);
  assert.ok(reports.open(1).rows.some((r) => r.id === 7));
  db.prepare("UPDATE reports SET status = 'closed' WHERE id IN (1, 2, 5, 7, 8)").run();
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
