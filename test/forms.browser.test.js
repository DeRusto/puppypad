const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');

const PORT = 3996;
const base = `http://localhost:${PORT}`;
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'puppypad-forms-'));
process.env.BASE_URL = base;
delete process.env.SMTP_HOST;
delete process.env.TURNSTILE_SECRET_KEY;

const app = require('../src/server');
let server;
let browser;
let skip;

before(async () => {
  server = app.listen(PORT);
  try {
    browser = await chromium.launch();
  } catch (e) {
    if (process.env.CI) throw e;
    skip = `no browser installed (${e.message.split('\n')[0]})`;
  }
});

after(async () => {
  if (browser) await browser.close();
  server.close();
});

const fields = 'input:not([type]), input:is([type=text], [type=search], [type=email], [type=password], [type=number], [type=file], [type=tel], [type=url]), textarea, select';

test('shared form fields stay readable and fit at phone and desktop widths', async (t) => {
  if (skip) return t.skip(skip);
  await confirmMember();

  for (const width of [375, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: 800 }, isMobile: width === 375 });
    try {
      for (const [route, field] of [
        ['/signup', '#username'], ['/login', '#password'], ['/browse', '#q'], ['/report', '#details']
      ]) {
        const res = await page.goto(base + route);
        assert.equal(res.status(), 200, route);
        await checkFields(page, route, field, width);
      }
      await page.locator('nav a[href="/login"]').click();
      await page.locator('#username').fill('formdog');
      await page.locator('#password').fill('longpassword1');
      await page.locator('form.stack button').click();
      await page.waitForURL('**/dashboard');
      await checkFields(page, '/dashboard', '#tagline', width);
      for (const [route, field] of [['/dashboard/style', '#st-width'], ['/dashboard/guestbook', '#gw']]) {
        const res = await page.goto(base + route);
        assert.equal(res.status(), 200, route);
        await checkFields(page, route, field, width);
      }
    } finally {
      await page.context().close();
    }
  }
});

async function confirmMember() {
  const log = console.log;
  let verificationUrl;
  console.log = (...args) => {
    if (String(args[0]).startsWith('[mail not configured]')) {
      verificationUrl = args[0].match(/http:\/\/[^\s]+\/verify\?token=[\w-]+/)?.[0];
    } else {
      log(...args);
    }
  };
  try {
    const signup = await fetch(base + '/signup', {
      method: 'POST',
      body: new URLSearchParams({ username: 'formdog', email: 'formdog@example.com', password: 'longpassword1', agree: '1' })
    });
    assert.equal(signup.status, 200);
  } finally {
    console.log = log;
  }
  assert.ok(verificationUrl, 'signup sends a confirmation link');
  const confirmation = await fetch(verificationUrl, { redirect: 'manual' });
  assert.equal(confirmation.headers.get('location'), '/dashboard');
}

async function checkFields(page, route, field, width) {
  const controls = page.locator(fields).filter({ visible: true });
  assert.ok(await controls.count(), `${route} has form fields`);
  for (const control of await controls.all()) {
    const info = await control.evaluate((el) => {
      const { left, right } = el.getBoundingClientRect();
      return {
        name: el.id || el.name,
        size: parseFloat(getComputedStyle(el).fontSize),
        fits: left >= 0 && right <= document.documentElement.clientWidth,
        honeypot: Boolean(el.closest('.hp'))
      };
    });
    const label = `${route} at ${width}px, ${info.name}`;
    assert.ok(info.size >= 16, `${label} has ${info.size}px text`);
    if (!info.honeypot) assert.ok(info.fits, `${label} fits the viewport`);
  }
  const focused = page.locator(field);
  await focused.click();
  assert.ok(await focused.evaluate((el) => el === document.activeElement), `${route} at ${width}px focuses ${field}`);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth) <= width, `${route} at ${width}px has no horizontal overflow`);
}
