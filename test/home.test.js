const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'puppypad-home-'));
process.env.BASE_URL = 'http://pad.test';
delete process.env.SMTP_HOST;
delete process.env.TURNSTILE_SECRET_KEY;

const { db } = require('../src/db');
const app = require('../src/server');
const get = (url) => request(app).get(url).set('Host', 'pad.test').set('X-Forwarded-For', '10.9.1.1');
const css = fs.readFileSync(path.join(__dirname, '../src/assets/site.css'), 'utf8');

const addSites = (count, prefix) => {
  const add = db.prepare("INSERT INTO users (username, email, pw_hash, verified, banned, hidden, updates, created_at, updated_at) VALUES (?, ?, 'x', 1, 0, 0, 1, ?, ?)");
  const old = Date.now() - 48 * 3600000;
  for (let i = 0; i < count; i++) add.run(`${prefix}${i}`, `${prefix}${i}@x.test`, old, old + i);
};

test('home hero heading says it is a free homepage', async () => {
  const html = (await get('/')).text;
  assert.match(html, /<h2>A free homepage, old-web style<\/h2>/);
  assert.doesNotMatch(html, /Your own pad on the web/);
});

test('sign-up action has one label in the nav, the hero and the signup form', async () => {
  const home = (await get('/')).text;
  const signup = (await get('/signup')).text;
  assert.equal([...home.matchAll(/<a[^>]*href="\/signup"[^>]*>([^<]*)<\/a>/g)].map((m) => m[1]).join('|'), 'Get a free pad|Get a free pad');
  assert.match(signup, /<button class="big">Get a free pad<\/button>/);
  assert.doesNotMatch(home + signup, /Claim your pad|Roll out my pad/);
});

test('with no sites the home page shows one empty-state line and no dog park link', async () => {
  const html = (await get('/')).text;
  assert.equal(html.split('The pad is clean. Make the first mess.').length - 1, 1);
  assert.doesNotMatch(html, /See them all in the dog park/);
  assert.doesNotMatch(html, /fetch a random pad/);
  assert.doesNotMatch(html, /Fetch a random pad/); // nor in the shared nav
});

test('with no sites a direct visit to /random says so instead of redirecting home', async () => {
  const res = await get('/random');
  assert.equal(res.status, 200);
  assert.match(res.text, /No pads to fetch yet/);
});

test('with sites the home page links to the dog park and drops the empty state', async () => {
  addSites(3, 'few');
  const html = (await get('/')).text;
  assert.match(html, /See them all in the dog park/);
  assert.match(html, /fetch a random pad first/);
  assert.match(html, /<a href="\/random">Fetch a random pad<\/a>/);
  assert.equal((await get('/random')).status, 302);
  assert.doesNotMatch(html, /The pad is clean/);
});

test('the pads-in-use count stays hidden below 50 and shows from 50', async () => {
  assert.doesNotMatch((await get('/')).text, /pads? in use/);
  addSites(46, 'many'); // 49 online
  assert.doesNotMatch((await get('/')).text, /pads? in use/);
  addSites(1, 'fifty');
  assert.match((await get('/')).text, /50 pads in use so far/);
});

test('feature tags use a thin solid border and the body font, and the hero paragraph is capped', () => {
  const stamp = css.match(/\.stamp\{([^}]*)\}/)[1];
  assert.match(stamp, /border:1px solid/);
  assert.doesNotMatch(stamp, /dashed|var\(--display\)/);
  assert.match(css.match(/\.lead\{([^}]*)\}/)[1], /max-width:65ch/);
});
