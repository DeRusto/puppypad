const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'puppypad-homeimg-'));
process.env.BASE_URL = 'http://pad.test';
delete process.env.SMTP_HOST;
delete process.env.TURNSTILE_SECRET_KEY;

const sharp = require('sharp');
const app = require('../src/server');
const get = (url) => request(app).get(url).set('Host', 'pad.test').set('X-Forwarded-For', '10.9.0.1');

const BUDGET_NAMES = ['pup-hero', 'pup-accident', 'pup-guestbook']; // the three the issue sizes the budget on
const NAMES = [...BUDGET_NAMES, 'pup-coder']; // staff picks' illustration shows only when picks exist
const BUDGET_BYTES = 60 * 1024;

test('home illustrations offer 1x and 2x webp variants through srcset', async () => {
  const html = (await get('/')).text;
  for (const name of BUDGET_NAMES) {
    const tag = html.match(new RegExp(`<img[^>]*src="/img/${name}-180\\.webp"[^>]*>`))?.[0];
    assert.ok(tag, `${name} uses its 180px file as the src`);
    assert.match(tag, new RegExp(`srcset="/img/${name}-180\\.webp 180w, /img/${name}-360\\.webp 360w"`));
    assert.match(tag, /sizes="180px"/);
    assert.match(tag, /alt="[^"]+"/);
    assert.match(tag, /width="180" height="\d+"/);
  }
});

test('each variant is served as webp at its stated width and the home weight stays small', async () => {
  const totals = { 180: 0, 360: 0 };
  for (const name of NAMES) {
    for (const width of [180, 360]) {
      const res = await get(`/img/${name}-${width}.webp`);
      assert.equal(res.status, 200, `${name}-${width}`);
      assert.match(res.headers['content-type'], /^image\/webp/);
      const meta = await sharp(res.body).metadata();
      assert.equal(meta.width, width);
      if (BUDGET_NAMES.includes(name)) totals[width] += res.body.length;
    }
  }
  assert.ok(totals[180] < BUDGET_BYTES, `1x total ${totals[180]}`);
  assert.ok(totals[360] < BUDGET_BYTES, `2x total ${totals[360]}`);
});

test('variants keep the artwork aspect ratio of the HTML width/height', async () => {
  const html = (await get('/')).text;
  for (const name of BUDGET_NAMES) {
    const height = Number(html.match(new RegExp(`src="/img/${name}-180\\.webp"[^>]*height="(\\d+)"`))[1]);
    const meta = await sharp(path.join(__dirname, '..', 'src', 'assets', `${name}-180.webp`)).metadata();
    assert.equal(meta.height, height, name);
  }
});
