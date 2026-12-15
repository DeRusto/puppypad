const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');

// a database as releases before this one made it: users.id without AUTOINCREMENT, so SQLite hands out max(id) + 1
function oldDatabase() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'puppypad-ids-'));
  const db = new Database(path.join(dir, 'puppypad.db'));
  db.exec(`
CREATE TABLE users (
  id INTEGER PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL UNIQUE,
  pw_hash TEXT NOT NULL,
  verified INTEGER NOT NULL DEFAULT 0,
  banned INTEGER NOT NULL DEFAULT 0,
  ban_reason TEXT,
  tagline TEXT NOT NULL DEFAULT '',
  hits INTEGER NOT NULL DEFAULT 0,
  signup_ip TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, csrf TEXT NOT NULL, expires INTEGER NOT NULL);
CREATE TABLE guestbook (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, name TEXT NOT NULL, message TEXT NOT NULL, ip TEXT, created_at INTEGER NOT NULL);
CREATE TABLE follows (follower_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, followed_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, created_at INTEGER NOT NULL, PRIMARY KEY (follower_id, followed_id));
CREATE TABLE card_styles (user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, source TEXT NOT NULL, css TEXT, error TEXT, art TEXT NOT NULL DEFAULT '[]', version INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX idx_users_updated ON users(updated_at);
`);
  const add = db.prepare("INSERT INTO users (id, username, email, pw_hash, created_at, updated_at) VALUES (?, ?, ?, 'h', ?, ?)");
  // ids with a gap, as deletions leave them
  for (const [id, name] of [[1, 'alpha'], [2, 'beta'], [4, 'delta'], [7, 'eta']]) add.run(id, name, `${name}@x.test`, 1000 + id, 2000 + id);
  db.prepare("INSERT INTO sessions VALUES ('s7', 7, 'c', 9999999999999)").run();
  db.prepare("INSERT INTO guestbook (user_id, name, message, created_at) VALUES (4, 'pal', 'hi', 1)").run();
  db.prepare('INSERT INTO follows VALUES (1, 7, 1)').run();
  db.prepare("INSERT INTO card_styles (user_id, source, version, updated_at) VALUES (7, 'a{}', 1, 1)").run();
  db.close();
  return dir;
}

// starts the app's database layer on dir in a child process, as a deploy would, so each run is a fresh startup
const startApp = (dir) => execFileSync(process.execPath, ['-e', "require('./src/db')"], { cwd: path.join(__dirname, '..'), env: { ...process.env, DATA_DIR: dir } });
const open = (dir) => new Database(path.join(dir, 'puppypad.db'));
const usersSql = (db) => db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'").get().sql;
const newLogin = (db, name) => db.prepare("INSERT INTO users (username, email, pw_hash, created_at, updated_at) VALUES (?, ?, 'h', 0, 0)")
  .run(name, `${name}@x.test`).lastInsertRowid;

test('startup makes users ids never reused, keeping every row, id, index and reference of an existing database', () => {
  const dir = oldDatabase();
  startApp(dir);
  const db = open(dir);
  assert.match(usersSql(db), /id INTEGER PRIMARY KEY AUTOINCREMENT/);
  assert.deepEqual(db.prepare('SELECT id, username, email, created_at, updated_at FROM users ORDER BY id').all(), [
    { id: 1, username: 'alpha', email: 'alpha@x.test', created_at: 1001, updated_at: 2001 },
    { id: 2, username: 'beta', email: 'beta@x.test', created_at: 1002, updated_at: 2002 },
    { id: 4, username: 'delta', email: 'delta@x.test', created_at: 1004, updated_at: 2004 },
    { id: 7, username: 'eta', email: 'eta@x.test', created_at: 1007, updated_at: 2007 },
  ]);
  // the rows that point at users still do, and still go with their user
  assert.deepEqual(db.prepare('SELECT user_id FROM sessions').all(), [{ user_id: 7 }]);
  assert.deepEqual(db.prepare('SELECT user_id FROM guestbook').all(), [{ user_id: 4 }]);
  assert.deepEqual(db.prepare('SELECT user_id FROM card_styles').all(), [{ user_id: 7 }]);
  // an extra site points at its login through the column a later step added; it survives the rebuild and goes with its login
  db.prepare("INSERT INTO users (id, username, email, pw_hash, login_id, created_at, updated_at) VALUES (5, 'epsilon', 'epsilon@x.test', 'h', 7, 0, 0)").run();
  assert.deepEqual(db.pragma('foreign_key_check'), []);
  const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'users' AND sql IS NOT NULL ORDER BY name").all().map((r) => r.name);
  for (const name of ['idx_users_api_key', 'idx_users_login', 'idx_users_stripe', 'idx_users_supporter', 'idx_users_updated']) assert.ok(indexes.includes(name), name);
  assert.throws(() => db.prepare("INSERT INTO users (username, email, pw_hash, created_at, updated_at) VALUES ('alpha', 'other@x.test', 'h', 0, 0)").run(), /UNIQUE/);

  // the highest id is deleted: the next login gets a new one, never 7 again
  db.pragma('foreign_keys = ON');
  db.prepare('DELETE FROM users WHERE id = 7').run();
  assert.deepEqual(db.prepare('SELECT COUNT(*) AS n FROM sessions').get(), { n: 0 });
  assert.deepEqual(db.prepare('SELECT COUNT(*) AS n FROM follows').get(), { n: 0 });
  assert.deepEqual(db.prepare('SELECT COUNT(*) AS n FROM card_styles').get(), { n: 0 });
  assert.equal(db.prepare('SELECT id FROM users WHERE id = 5').get(), undefined);
  const { lastInsertRowid } = db.prepare("INSERT INTO users (username, email, pw_hash, created_at, updated_at) VALUES ('theta', 'theta@x.test', 'h', 0, 0)").run();
  assert.equal(lastInsertRowid, 8);
  db.close();

  // a second startup changes nothing, and still never reuses the deleted ids
  startApp(dir);
  const again = open(dir);
  assert.deepEqual(again.prepare('SELECT id FROM users ORDER BY id').all().map((r) => r.id), [1, 2, 4, 8]);
  again.prepare('DELETE FROM users WHERE id = 8').run();
  assert.equal(again.prepare("INSERT INTO users (username, email, pw_hash, created_at, updated_at) VALUES ('iota', 'iota@x.test', 'h', 0, 0)").run().lastInsertRowid, 9);
  again.close();
});

test('a new database makes users ids never reused from the start', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'puppypad-ids-'));
  startApp(dir);
  const db = open(dir);
  assert.match(usersSql(db), /id INTEGER PRIMARY KEY AUTOINCREMENT/);
  db.close();
});

for (const alreadyMigrated of [false, true]) {
  test(`startup skips a deleted login's referenced id ${alreadyMigrated ? 'after a prior rebuild' : 'when rebuilding users'}`, (t) => {
    const dir = oldDatabase();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    if (alreadyMigrated) startApp(dir);
    const before = open(dir);
    // A report keeps its Site's id on deletion. The stored reference can outlive both the Site and its held name.
    before.exec(`CREATE TABLE IF NOT EXISTS reports (
      id INTEGER PRIMARY KEY, site TEXT NOT NULL, reason TEXT NOT NULL, details TEXT NOT NULL, reporter_email TEXT, ip TEXT,
      status TEXT NOT NULL DEFAULT 'open', created_at INTEGER NOT NULL, site_id INTEGER
    );
    INSERT INTO reports (site, site_id, reason, details, status, created_at) VALUES ('gone', 8, 'Spam', 'x', 'orphaned', 0);`);
    before.close();

    startApp(dir);
    const after = open(dir);
    assert.equal(newLogin(after, 'new-login'), 9);
    after.prepare('DELETE FROM users WHERE id = 9').run();
    after.close();

    startApp(dir);
    const restarted = open(dir);
    assert.equal(newLogin(restarted, 'next-login'), 10);
    restarted.close();
  });
}
