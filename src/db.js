const Database = require('better-sqlite3');
const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const SITES_DIR = path.join(DATA_DIR, 'sites');
const SHOTS_DIR = path.join(DATA_DIR, 'shots');
fs.mkdirSync(SITES_DIR, { recursive: true });
fs.mkdirSync(SHOTS_DIR, { recursive: true });

const db = new Database(path.join(DATA_DIR, 'puppypad.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT, -- never reused: see neverReuseUserIds below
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
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf TEXT NOT NULL,
  expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS tokens (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS guestbook (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  message TEXT NOT NULL,
  ip TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS reports (
  id INTEGER PRIMARY KEY,
  site TEXT NOT NULL,
  reason TEXT NOT NULL,
  details TEXT NOT NULL,
  reporter_email TEXT,
  ip TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS follows (
  follower_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  followed_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (follower_id, followed_id)
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS released_names (
  name TEXT PRIMARY KEY,
  released_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS admin_log (
  id INTEGER PRIMARY KEY,
  admin TEXT NOT NULL,
  action TEXT NOT NULL,
  site TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
-- visitor stats: no cookies or IPs, just counts per UTC day, kept 30 days
CREATE TABLE IF NOT EXISTS page_views (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  path TEXT NOT NULL,
  views INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day, path)
);
CREATE TABLE IF NOT EXISTS referrers (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  host TEXT NOT NULL,
  views INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day, host)
);
-- comments on a member's profile (event_id NULL) or on one of their feed updates; user_id is the member whose space it is
CREATE TABLE IF NOT EXISTS comments (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  author_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  event_id INTEGER REFERENCES events(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS likes (
  event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (event_id, user_id)
);
CREATE TABLE IF NOT EXISTS blocks (
  blocker_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  blocked_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (blocker_id, blocked_id)
);
-- a Site's card style on /browse. source is the truth, exactly as typed; css, art (JSON list of Site file paths the
-- css placeholders index into) and version are derived by src/cardstyle.js. css is NULL when the sanitizer at
-- version rejects source, and error says why; startup rebuilds every row whose version is older than the sanitizer's
CREATE TABLE IF NOT EXISTS card_styles (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  css TEXT,
  error TEXT,
  art TEXT NOT NULL DEFAULT '[]',
  version INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
-- why an admin cleared a Site's card style, shown to the member until their next save that isn't rejected, even an empty one
CREATE TABLE IF NOT EXISTS card_notes (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  reason TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
-- a Custom domain claim (src/domains.js), one per Site at most. state: pending, verified, live, failing or ended
-- (end_reason expired, uncertified, dns_failed, dns_unchecked, lapsed, abandoned, moved or moderator; kept only so the dashboard can say what happened).
-- last_error is the latest check's reason, or a moderator's reason; mailed marks the support lapse emails sent;
-- created_at and failing_since move on while CUSTOM_DOMAINS is off, and grace_shift lengthens a lapse grace, so no clock runs then
CREATE TABLE IF NOT EXISTS custom_domains (
  id INTEGER PRIMARY KEY AUTOINCREMENT, -- never reused, so a check still running for a removed claim can't land on a new one
  site_id INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  host TEXT NOT NULL,
  proof TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  end_reason TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  verified_at INTEGER NOT NULL DEFAULT 0,
  live_at INTEGER NOT NULL DEFAULT 0,
  ended_at INTEGER NOT NULL DEFAULT 0,
  misses INTEGER NOT NULL DEFAULT 0,
  failing_since INTEGER NOT NULL DEFAULT 0,
  last_error TEXT NOT NULL DEFAULT '',
  txt_ok INTEGER NOT NULL DEFAULT 0,
  addrs_ok INTEGER NOT NULL DEFAULT 0,
  checked_at INTEGER NOT NULL DEFAULT 0,
  mailed TEXT NOT NULL DEFAULT '',
  grace_shift INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_domains_host ON custom_domains(host);
-- app-wide values that must survive a restart, by key: domains_run is when the last domain housekeeping ran
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
-- one Site at a time holds a host (these states are HELD in src/domains.js); pending claims on it may be many
CREATE UNIQUE INDEX IF NOT EXISTS idx_domains_held ON custom_domains(host) WHERE state IN ('verified', 'live', 'failing');
CREATE INDEX IF NOT EXISTS idx_comments_user ON comments(user_id, id);
CREATE INDEX IF NOT EXISTS idx_comments_event ON comments(event_id);
CREATE INDEX IF NOT EXISTS idx_events_user ON events(user_id, id);
CREATE INDEX IF NOT EXISTS idx_follows_followed ON follows(followed_id);
CREATE INDEX IF NOT EXISTS idx_users_updated ON users(updated_at);
CREATE INDEX IF NOT EXISTS idx_guestbook_user ON guestbook(user_id, id);
`);

// columns added after v0.1
const cols = new Set(db.prepare('PRAGMA table_info(users)').all().map((c) => c.name));
for (const [name, def] of [['updates', 'INTEGER NOT NULL DEFAULT 0'], ['shot_dirty', 'INTEGER NOT NULL DEFAULT 0'], ['shot_at', 'INTEGER NOT NULL DEFAULT 0'], ['new_email', 'TEXT'], ['webring', 'INTEGER NOT NULL DEFAULT 0'], ['hidden', 'INTEGER NOT NULL DEFAULT 0'], ['gb_words', "TEXT NOT NULL DEFAULT ''"], ['gb_ips', "TEXT NOT NULL DEFAULT ''"], ['bw_day', "TEXT NOT NULL DEFAULT ''"], ['bw_bytes', 'INTEGER NOT NULL DEFAULT 0'], ['starter', "TEXT NOT NULL DEFAULT ''"], ['quota_mb', 'INTEGER NOT NULL DEFAULT 0'], ['tags', "TEXT NOT NULL DEFAULT ''"], ['gb_notify', "TEXT NOT NULL DEFAULT 'daily'"], ['gb_digest_at', 'INTEGER NOT NULL DEFAULT 0'], ['renamed_at', 'INTEGER NOT NULL DEFAULT 0'], ['staff_pick', 'INTEGER NOT NULL DEFAULT 0'], ['sotw_at', 'INTEGER NOT NULL DEFAULT 0'], ['notes_seen_at', 'INTEGER NOT NULL DEFAULT 0'], ['note_mail', "TEXT NOT NULL DEFAULT ''"], ['digest', 'INTEGER NOT NULL DEFAULT 0'], ['digest_at', 'INTEGER NOT NULL DEFAULT 0'], ['status', "TEXT NOT NULL DEFAULT ''"], ['api_key', "TEXT NOT NULL DEFAULT ''"], ['totp_secret', "TEXT NOT NULL DEFAULT ''"], ['totp_step', 'INTEGER NOT NULL DEFAULT 0'], ['totp_codes', "TEXT NOT NULL DEFAULT ''"], ['supporter_until', 'INTEGER NOT NULL DEFAULT 0'], ['stripe_customer_id', "TEXT NOT NULL DEFAULT ''"], ['supporter_granted_until', 'INTEGER NOT NULL DEFAULT 0'], ['admin_hidden', 'INTEGER NOT NULL DEFAULT 0'], ['admin_hide_reason', "TEXT NOT NULL DEFAULT ''"]]) {
  if (!cols.has(name)) db.exec(`ALTER TABLE users ADD COLUMN ${name} ${def}`);
}
// Signup intent belongs to the login and is independent of verification tokens and paid support.
if (!cols.has('signup_support_plan')) db.exec("ALTER TABLE users ADD COLUMN signup_support_plan TEXT NOT NULL DEFAULT ''");
// before granted time had its own column, an admin grant went into supporter_until; a login with no Stripe customer can only have had a grant.
// shortcut: a grant on a login that also has a Stripe customer can't be told apart from paid time, so it stays paid; an admin can grant it again
if (!cols.has('supporter_granted_until')) db.exec("UPDATE users SET supporter_granted_until = supporter_until, supporter_until = 0 WHERE stripe_customer_id = '' AND supporter_until > 0");
// two-factor login: totp_secret is '' when it is off; totp_step is the last code's step, so a code works once;
// totp_codes holds the sha256 of each unused recovery code, one per line
// login_id: a supporter's extra site is its own row (files, stats and guestbook stay keyed by site) pointing at the login row that owns it;
// it has no password of its own. Made by src/schema.js, which also holds the way back for older releases.
// gb_ips is only for older releases: blocked guestbook addresses live in guestbook_blocks (src/schema.js step 2)
require('./schema').up(db);
// the API key's sha256; '' when the member has none
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_api_key ON users(api_key) WHERE api_key != ''");
// the Stripe webhook finds its member by customer; the flair query by who still supports
db.exec("CREATE INDEX IF NOT EXISTS idx_users_stripe ON users(stripe_customer_id) WHERE stripe_customer_id != ''");
db.exec('CREATE INDEX IF NOT EXISTS idx_users_supporter ON users(supporter_until) WHERE supporter_until > 0');
// existing guestbooks start their first digest from now, not from every entry ever signed
if (!cols.has('gb_digest_at')) db.prepare('UPDATE users SET gb_digest_at = ?').run(Date.now());
// existing members' old followers are not news
if (!cols.has('notes_seen_at')) db.prepare('UPDATE users SET notes_seen_at = ?').run(Date.now());
if (!db.prepare('PRAGMA table_info(guestbook)').all().some((c) => c.name === 'approved')) db.exec('ALTER TABLE guestbook ADD COLUMN approved INTEGER NOT NULL DEFAULT 1');
// a name left behind by a rename points at its site, so the old address redirects while the name is held
if (!db.prepare('PRAGMA table_info(released_names)').all().some((c) => c.name === 'user_id')) db.exec('ALTER TABLE released_names ADD COLUMN user_id INTEGER REFERENCES users(id) ON DELETE SET NULL');
// the files an update changed, newest first, one per line
if (!db.prepare('PRAGMA table_info(events)').all().some((c) => c.name === 'files')) db.exec("ALTER TABLE events ADD COLUMN files TEXT NOT NULL DEFAULT ''");

// users.id is never handed out twice, so a request still waiting on Stripe for a deleted login, or a late Stripe event,
// can't land on a new login that took its id. Databases made before had a plain INTEGER PRIMARY KEY, which SQLite
// reuses (max(id) + 1), and SQLite can't add AUTOINCREMENT in place, so the table is rebuilt once, with SQLite's own
// steps (sqlite.org/lang_altertable.html#otheralter): the same definition with AUTOINCREMENT, every row with its id,
// its indexes, and the rows in other tables that point at it, untouched. Copying the rows sets the counter to the
// highest id. Older releases run fine on the rebuilt table, so a downgrade needs no step in src/schema.js.
function neverReuseUserIds() {
  const { sql } = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'").get();
  if (/\bAUTOINCREMENT\b/i.test(sql)) return;
  const rebuilt = sql.replace(/^CREATE TABLE\s+("?)users\1\s*\(/i, 'CREATE TABLE users_rebuilt (').replace(/\bid INTEGER PRIMARY KEY\b/i, 'id INTEGER PRIMARY KEY AUTOINCREMENT');
  if (!rebuilt.startsWith('CREATE TABLE users_rebuilt (') || !/AUTOINCREMENT/.test(rebuilt)) throw new Error(`users table not understood, not rebuilt: ${sql}`);
  const extras = db.prepare("SELECT sql FROM sqlite_master WHERE type IN ('index', 'trigger') AND tbl_name = 'users' AND sql IS NOT NULL").all().map((r) => r.sql);
  // off for the rebuild: with it on, dropping the old table would delete every row that points at a user.
  // SQLite only honours the switch outside a transaction
  db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => {
      db.exec(rebuilt);
      db.exec('INSERT INTO users_rebuilt SELECT * FROM users');
      db.exec('DROP TABLE users');
      db.exec('ALTER TABLE users_rebuilt RENAME TO users');
      for (const s of extras) db.exec(s);
      const broken = db.pragma('foreign_key_check');
      if (broken.length) throw new Error(`users rebuild would break ${broken.length} references; rolled back`);
    })();
  } finally {
    db.pragma('foreign_keys = ON');
  }
}
neverReuseUserIds();

// a report belongs to its Site by id (src/reports.js). Reports made before site_id, or by an older release, get the
// Site that has their name now, unless that Site took the name later (a name claimed again after its 90-day hold, as
// NAME_HOLD in src/names.js): it signed up after the report, or renamed more than the hold after it. Reports always
// moved along with a rename, so a rename sooner than that carried the Site's own reports to its new name. An open one
// left with no Site is orphaned, so it can't attach to whoever claims the name next. Shortcut: a Site's own report that
// sat open past the hold before a rename is orphaned too, rather than risk handing it to the wrong Site
if (!db.prepare('PRAGMA table_info(reports)').all().some((c) => c.name === 'site_id')) db.exec('ALTER TABLE reports ADD COLUMN site_id INTEGER');
db.transaction(() => {
  db.exec(`UPDATE reports SET site_id = (SELECT u.id FROM users u WHERE u.username = reports.site AND u.created_at <= reports.created_at AND u.renamed_at < reports.created_at + 90 * 86400000)
    WHERE site_id IS NULL AND status = 'open'`);
  db.exec("UPDATE reports SET status = 'orphaned' WHERE site_id IS NULL AND status = 'open'");
})();
db.exec('CREATE INDEX IF NOT EXISTS idx_reports_site ON reports(site_id)');

module.exports = { db, DATA_DIR, SITES_DIR, SHOTS_DIR };
