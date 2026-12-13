const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'puppypad-admin-'));
const PORT = 3997;
process.env.DATA_DIR = data;
process.env.BASE_URL = `http://localhost:${PORT}`;
process.env.ADMIN_EMAILS = 'boss@example.com';

const app = require('../src/server');
const { db } = require('../src/db');
const { createSessions } = require('../src/sessions');

test('Enter in an admin form leaves moderation and staff picks unchanged', async (t) => {
  let browser;
  try {
    browser = await require('playwright').chromium.launch();
  } catch (e) {
    if (process.env.CI) throw e;
    return t.skip(`no browser installed (${e.message.split('\n')[0]})`);
  }
  t.after(() => browser.close());
  const server = app.listen(PORT);
  t.after(() => server.close());
  const base = process.env.BASE_URL;
  const weeklySince = Date.now();
  const add = db.prepare("INSERT INTO users (username, email, pw_hash, verified, created_at, updated_at) VALUES (?, ?, 'x', 1, ?, ?)");
  const boss = add.run('browserboss', 'boss@example.com', weeklySince, weeklySince).lastInsertRowid;
  add.run('browserdog', 'browserdog@example.com', weeklySince, weeklySince);
  const weekly = add.run('weeklydog', 'weeklydog@example.com', weeklySince, weeklySince).lastInsertRowid;
  db.prepare('UPDATE users SET sotw_at = ? WHERE id = ?').run(weeklySince, weekly);
  const page = await browser.newPage();
  await page.context().addCookies([{ name: 'sid', value: createSessions({}).start(boss), url: base }]);

  const siteState = db.prepare('SELECT username, banned, staff_pick, sotw_at FROM users ORDER BY id');
  const logCount = db.prepare('SELECT COUNT(*) AS count FROM admin_log');
  const initial = siteState.all();
  for (const [field, route] of [
    ['bsite', 'ban'], ['breason', 'ban'], ['bconfirmation', 'ban'], ['fsite', 'feature'],
  ]) {
    await t.test(`Enter in #${field}`, async (t) => {
      await page.goto(`${base}/admin?site=browserdog`);
      await page.locator('#breason').fill('Synthetic spam report');
      if (field === 'bconfirmation') {
        await page.getByText('Delete for good', { exact: true }).click();
        await page.locator('#bconfirmation').fill('browserdog', { timeout: 2000 });
      }
      if (field === 'fsite') await page.getByText('Staff picks and site of the week', { exact: true }).click();
      const [response] = await Promise.all([
        page.waitForResponse((r) => r.url() === `${base}/admin/${route}` && r.request().method() === 'POST'),
        page.locator(`#${field}`).press('Enter'),
      ]);
      const fields = siteState.all();
      const entries = logCount.get().count;
      t.diagnostic(`#${field}: ${fields.find((s) => s.username === 'browserdog').banned ? 'Site taken down' : 'Site online'}, site of the week: ${fields.find((s) => s.sotw_at)?.username}, moderation log entries: ${entries}`);
      assert.deepEqual(fields, initial);
      assert.equal(entries, 0);
      assert.equal(response.status(), 204);
    });
    // Each keypress starts from the same Site state, even when run against the original forms.
    db.prepare('UPDATE users SET banned = 0, sotw_at = CASE WHEN id = ? THEN ? ELSE 0 END').run(weekly, weeklySince);
    db.prepare('DELETE FROM admin_log').run();
  }
});
