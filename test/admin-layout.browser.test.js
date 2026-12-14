const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'puppypad-admin-layout-'));
const PORT = 3994;
process.env.DATA_DIR = data;
process.env.BASE_URL = `http://localhost:${PORT}`;
process.env.ADMIN_EMAILS = 'boss@example.com';

const app = require('../src/server');
const { db } = require('../src/db');
const { createSessions } = require('../src/sessions');

test('no admin table scrolls sideways and every report row keeps its actions beside the site name', async (t) => {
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
  const now = Date.now();
  const add = db.prepare("INSERT INTO users (username, email, pw_hash, verified, created_at, updated_at, signup_ip, banned) VALUES (?, ?, 'x', 1, ?, ?, ?, ?)");
  const boss = add.run('layoutboss', 'boss@example.com', now, now, '203.0.113.1', 0).lastInsertRowid;
  const longName = 'a-very-long-site-name-for-a-small-phone';
  add.run(longName, `${longName}@an-equally-long-mail-domain.example.com`, now, now, '2001:db8:85a3:0:0:8a2e:370:7334', 0);
  add.run('banneddog', 'banneddog@example.com', now, now, '203.0.113.2', 1);
  for (let i = 0; i < 3; i++) {
    db.prepare("INSERT INTO reports (site, site_id, reason, details, reporter_email, ip, created_at) VALUES (?, (SELECT id FROM users WHERE username = ?), 'Spam', ?, 'reporter-with-a-long-address@example.com', '2001:db8:85a3:0:0:8a2e:370:7334', ?)")
      .run(longName, longName, 'Sells pills and links to a page that asks visitors for their password '.repeat(3), now - i * 60000);
    db.prepare("INSERT INTO admin_log (admin, action, site, detail, created_at) VALUES ('boss', 'take down', ?, ?, ?)").run(longName, 'Phishing page that copies a bank login form '.repeat(2), now - i * 60000);
  }
  const page = await browser.newPage();
  await page.context().addCookies([{ name: 'sid', value: createSessions({}).start(boss), url: base }]);

  for (const [width, height] of [[375, 800], [768, 900], [1440, 900]]) {
    await t.test(`at ${width}px`, async () => {
      await page.setViewportSize({ width, height });
      await page.goto(`${base}/admin`);
      const info = await page.evaluate(() => ({
        pageScrolls: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        tables: [...document.querySelectorAll('table')].map((tb) => ({
          overflows: tb.getBoundingClientRect().right > tb.parentElement.getBoundingClientRect().right + 1 || tb.scrollWidth > tb.clientWidth + 1,
        })),
        scrollBoxes: [...document.querySelectorAll('.scroll')].map((el) => ({
          scrolls: el.scrollWidth > el.clientWidth,
          focusable: el.tabIndex === 0 && el.getAttribute('role') === 'region' && !!el.getAttribute('aria-label'),
        })),
        actionsBesideSite: [...document.querySelectorAll('#reports tr')].slice(1).map((tr) => {
          const link = tr.querySelector('td a').getBoundingClientRect();
          const close = tr.querySelector('button.link').getBoundingClientRect();
          const vw = document.documentElement.clientWidth;
          return { onScreen: close.right <= vw && close.left >= 0, sameBlock: close.top - link.bottom < 40 };
        }),
      }));
      assert.equal(info.pageScrolls, false, 'page scrolls sideways');
      assert.ok(info.tables.length >= 4);
      assert.deepEqual(info.tables.filter((tb) => tb.overflows), []);
      for (const box of info.scrollBoxes) assert.ok(!box.scrolls || box.focusable, 'a scrolling box is keyboard-focusable');
      assert.equal(info.actionsBesideSite.length, 3);
      for (const r of info.actionsBesideSite) assert.deepEqual(r, { onScreen: true, sameBlock: true });
    });
  }
});
