// Login: what a member signs in with. A supporter's extra sites are their own users rows pointing at the
// login's row through login_id; email, password, two-factor login, supporter status and admin rights live on the
// login's row only. Every function here takes any site row, a login's own or an extra one, and answers for its
// login, so no caller has to remember which row a fact lives on.
const { db } = require('./db');
const { createReports } = require('./reports');
const { keyedQueue } = require('./util');

// Taken down (users.banned): UP is not taken down, ALONE was taken down on its own, WITH_LOGIN only along with its login
const UP = 0;
const ALONE = 1;
const WITH_LOGIN = 2;

// cfg for the admin list and limits; removeSite(site) deletes a site's folder, screenshot and history (Site files);
// dropShot(site) deletes its screenshot; holdName(name) holds a deleted Site's name (src/names.js);
// closeReports(site) closes every report on a Site taken down and orphanReports(sites) the open ones on Sites deleted
// (src/reports.js); the server passes its reports module's, the default is a plain one so the module works on its own
function createLogins({ cfg, removeSite, dropShot, holdName, closeReports = createReports().closeFor, orphanReports = createReports().orphan }) {
  const byId = db.prepare('SELECT * FROM users WHERE id = ?');
  const idOf = (site) => site.login_id || site.id;
  const loginOf = (site) => (site.login_id ? byId.get(site.login_id) : site);
  const isLogin = (site) => !site.login_id;
  // the login and its extra sites, oldest first
  const sitesOf = (site) => db.prepare('SELECT * FROM users WHERE id = ? OR login_id = ? ORDER BY id').all(idOf(site), idOf(site));
  const isAdmin = (site) => { const login = loginOf(site); return !!login.verified && cfg.ADMIN_EMAILS.has(login.email); };
  // support lasts until the later of paid time (supporter_until, from Stripe) and granted time (from an admin); takes a login row
  const supporterUntil = (login) => Math.max(login.supporter_until, login.supporter_granted_until);
  const supporterUntilSql = (t = '') => `MAX(${t}supporter_until, ${t}supporter_granted_until)`; // the same, for a query; t is a table alias like 'o.'
  const isSupporter = (site) => supporterUntil(loginOf(site)) > Date.now() || isAdmin(site);

  // Each site keeps the largest QUOTA_MB it has had: raising it in .env grows every site, lowering it only affects new signups
  const quotaMB = (site) => Math.max(site.quota_mb || 0, cfg.QUOTA_MB);
  // what a site may store: free limits, or bigger ones and any file type while its login supports.
  // When support lapses nothing is deleted; uploads are refused until the site is back under the free limits
  const limitsFor = (site) => {
    const sup = isSupporter(site);
    return {
      quotaMB: sup ? Math.max(quotaMB(site), cfg.SUPPORTER_QUOTA_MB) : quotaMB(site),
      fileMB: sup ? Math.max(cfg.MAX_FILE_MB, cfg.SUPPORTER_MAX_FILE_MB) : cfg.MAX_FILE_MB,
      anyType: sup,
      historyDays: sup ? cfg.SUPPORTER_HISTORY_DAYS : cfg.HISTORY_DAYS,
    };
  };

  // One login's checkouts, renames and deletions run one at a time: exclusive(site, fn) runs fn once every earlier one for
  // the same login has finished (or failed), and gives its result. A deletion that reads the login, waits on Stripe and
  // deletes can then never see a checkout or rename land in between, and an abandoned one leaves nothing behind.
  // An in-process queue rather than a 'deleting' mark on the row: the app is one Node process, so it covers every request,
  // needs no column, and can't be left set by a crash. shortcut: use a row lock if the app ever runs as several processes
  const queue = keyedQueue();
  const exclusive = (site, fn) => queue.run(idOf(site), fn);
  const busy = queue.size; // for tests: logins with work running or waiting
  // the Site as it is now, if it is still the one the caller read (id, signup time and name), else undefined
  const current = (site) => db.prepare('SELECT * FROM users WHERE id = ? AND created_at = ? AND username = ?').get(site.id, site.created_at, site.username);

  // An extra site goes alone; a login takes its extra sites along. Deleted names are held (src/names.js), except a
  // never-confirmed Site's, which was never online, and with hold: false, the rollback of a Site whose making
  // failed, whose name was never served. inTransaction(site) commits with the rows.
  // site is the row as the caller read it, maybe before waiting on Stripe: it is deleted only if that same Site is still
  // there (id, signup time and name), checked in the transaction that deletes it, so a delete that already happened, or
  // a new Site holding its id or name, makes this a no-op. false then, and nothing else happens.
  function remove(site, { inTransaction, hold = true } = {}) {
    const extra = db.transaction(() => {
      if (!current(site)) return null;
      const sites = db.prepare('SELECT * FROM users WHERE login_id = ?').all(site.id);
      if (hold) for (const s of sites) holdName(s.username);
      orphanReports([...sites, site]);
      db.prepare('DELETE FROM users WHERE id = ?').run(site.id);
      if (hold && site.verified) holdName(site.username);
      if (inTransaction) inTransaction(site);
      return sites;
    })();
    if (!extra) return false;
    for (const s of extra) removeSite(s);
    removeSite(site);
    return true;
  }

  // A login's take-down covers its Online extra sites (as WITH_LOGIN); an extra site's covers only itself.
  // inTransaction(sites) commits with the rows; the shots go after.
  function takeDown(site, reason, { inTransaction } = {}) {
    const sites = isLogin(site) ? sitesOf(site).filter((s) => s.id === site.id || s.banned === UP) : [site];
    db.transaction(() => {
      for (const s of sites) {
        db.prepare('UPDATE users SET banned = ?, ban_reason = ? WHERE id = ?').run(s.id === site.id ? ALONE : WITH_LOGIN, reason, s.id);
        closeReports(s);
      }
      if (inTransaction) inTransaction(sites);
    })();
    for (const s of sites) dropShot(s);
  }
  // Brings back the site, and for a login the extra sites marked WITH_LOGIN, never one taken down on its own (ALONE).
  // 'login-down', changing nothing, for an extra site whose login is taken down: no Online Site under a taken-down login
  function restore(site, { inTransaction } = {}) {
    if (!isLogin(site) && loginOf(site).banned) return 'login-down';
    const sites = isLogin(site) ? sitesOf(site).filter((s) => s.id === site.id || s.banned === WITH_LOGIN) : [site];
    db.transaction(() => {
      for (const s of sites) db.prepare('UPDATE users SET banned = ?, ban_reason = NULL, shot_dirty = 1 WHERE id = ?').run(UP, s.id);
      if (inTransaction) inTransaction(sites);
    })();
    return 'ok';
  }

  return { loginOf, isLogin, sitesOf, exclusive, busy, current, isAdmin, supporterUntil, supporterUntilSql, isSupporter, limitsFor, remove, takeDown, restore };
}

module.exports = { createLogins };
