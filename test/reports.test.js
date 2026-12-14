const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'puppypad-reports-'));
const { db } = require('../src/db');
const { PER_PAGE } = require('../src/util');
const { createReports } = require('../src/reports');

const mail = [];
const reports = createReports({
  cfg: { ABUSE_EMAIL: 'abuse@pad.test', SITE_NAME: 'Pad', BASE_URL: 'http://pad.test' },
  sendMail: async (...a) => { mail.push(a); return true; },
});
const rowsFor = (site) => db.prepare('SELECT * FROM reports WHERE site = ? ORDER BY id').all(site);
const site = (username) => ({ username });

test('file stores a visitor report with its reporter and mails abuse', async () => {
  mail.length = 0;
  await reports.file(site('filed'), { reason: 'Spam', details: 'buy pills', email: ' who@x.test ', ip: '203.0.113.5' });
  const [r] = rowsFor('filed');
  assert.equal(r.reason, 'Spam');
  assert.equal(r.details, 'buy pills');
  assert.equal(r.reporter_email, 'who@x.test');
  assert.equal(r.ip, '203.0.113.5');
  assert.equal(r.status, 'open');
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
  db.prepare("INSERT INTO reports (site, reason, details, created_at) VALUES ('spammy', 'Spam', 'x', 0)").run();
  reports.autoFlag(site('spammy'), 'p.html: password field');
  assert.equal(rowsFor('spammy').length, 2);
});

test('close closes one open report and returns it; a missing or closed id gives null', () => {
  const id = db.prepare("INSERT INTO reports (site, reason, details, created_at) VALUES ('closing', 'Spam', 'pills', 0)").run().lastInsertRowid;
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
  for (const s of ['down', 'down', 'other']) db.prepare("INSERT INTO reports (site, reason, details, created_at) VALUES (?, 'Spam', 'x', 0)").run(s);
  reports.closeFor(site('down'));
  assert.deepEqual(rowsFor('down').map((r) => r.status), ['closed', 'closed']);
  assert.equal(rowsFor('other')[0].status, 'open');
});

test('rename moves a Site\'s reports to its new name', () => {
  db.prepare("INSERT INTO reports (site, reason, details, created_at) VALUES ('old-name', 'Spam', 'x', 0)").run();
  reports.rename('old-name', 'new-name');
  assert.equal(rowsFor('old-name').length, 0);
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
