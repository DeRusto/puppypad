const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'puppypad-fonts-'));
process.env.BASE_URL = 'http://pad.test';
delete process.env.SMTP_HOST;
delete process.env.TURNSTILE_SECRET_KEY;

const app = require('../src/server');
const get = (url) => request(app).get(url).set('Host', 'pad.test').set('X-Forwarded-For', '10.9.0.2');
const css = fs.readFileSync(path.join(__dirname, '..', 'src', 'assets', 'site.css'), 'utf8');

test('display font stack ends in the body sans stack, not generic cursive', () => {
  const stack = css.match(/--display:([^;}]+)/)[1];
  assert.match(stack, /^"Comic Sans MS","Comic Neue"/);
  assert.doesNotMatch(stack, /cursive/);
  assert.match(stack, /sans-serif$/);
});

for (const [file, weight] of [['comic-neue-regular', 400], ['comic-neue-bold', 700]]) {
  test(`${file}.woff2 is declared with font-display swap and served as a cacheable font`, async () => {
    assert.match(css, new RegExp(`@font-face\\{[^}]*font-family:"Comic Neue"[^}]*font-weight:${weight}[^}]*url\\(/fonts/${file}\\.woff2\\)[^}]*font-display:swap|@font-face\\{[^}]*font-display:swap[^}]*url\\(/fonts/${file}\\.woff2\\)`));
    const res = await get(`/fonts/${file}.woff2`);
    assert.equal(res.status, 200);
    assert.match(res.headers['content-type'], /font\/woff2/);
    assert.match(res.headers['cache-control'], /max-age=\d{7,}/);
    assert.ok(res.body.length > 10000 && res.body.length < 30000);
  });
}

test('only the shipped font files are served', async () => {
  assert.equal((await get('/fonts/nope.woff2')).status, 404);
  assert.equal((await get('/fonts/OFL.txt')).status, 200);
});

test('the Content-Security-Policy lets the page load same-origin fonts', async () => {
  const csp = (await get('/')).headers['content-security-policy'];
  assert.match(csp, /default-src 'self'/);
  assert.doesNotMatch(csp, /font-src (?!'self')/);
});

test('font files may be loaded cross-origin, by member subdomains', async () => {
  const res = await get('/fonts/comic-neue-bold.woff2');
  assert.equal(res.headers['access-control-allow-origin'], '*');
});

test('pages on member subdomains declare Comic Neue from the main site and never fall back to cursive', async () => {
  const res = await request(app).get('/').set('Host', 'nobody.pad.test').set('X-Forwarded-For', '10.9.0.3');
  assert.equal(res.status, 404);
  assert.match(res.text, /@font-face\{[^}]*url\(http:\/\/pad\.test\/fonts\/comic-neue-bold\.woff2\)/);
  assert.doesNotMatch(res.text, /cursive/);
});

test('member-subdomain pages declare both Comic Neue weights, since body text there is regular', async () => {
  const res = await request(app).get('/').set('Host', 'nobody.pad.test').set('X-Forwarded-For', '10.9.0.4');
  assert.match(res.text, /@font-face\{[^}]*font-weight:400[^}]*comic-neue-regular\.woff2/);
  assert.match(res.text, /@font-face\{[^}]*font-weight:700[^}]*comic-neue-bold\.woff2/);
});
