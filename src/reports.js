// Reports: the moderation queue (GLOSSARY.md). Every read and write of the reports table lives here: a visitor's
// report, the phishing check's Auto-flag, the /admin queue, closing, take-down, rename and the IP sweep. Callers hand
// in a Site's row or name and plain values, never req or res. A report keys on the Site's name, as text, so it
// outlives a deleted Site; a rename moves it along.
const { db } = require('./db');
const U = require('./util');

const { DAY, PER_PAGE } = U;
const IP_KEEP = 90 * DAY; // reporter IPs are erased after this (src/guestbook.js keeps its own); the privacy page promises it

// sendMail(to, subject, text) mails cfg.ABUSE_EMAIL about each new report; only file and autoFlag use cfg or sendMail,
// so a module made without them (the default Site files, logins and names fall back on) may only close, rename and sweep
function createReports({ cfg, sendMail } = {}) {
  const mailAbuse = (kind, site, text) => sendMail(cfg.ABUSE_EMAIL, `[${cfg.SITE_NAME}] ${kind}: ${site}`, `${text}\n\nReview: ${cfg.BASE_URL}/admin`);

  // a visitor's report; resolves once abuse is mailed. reason is shown in the mail as given, stored capped (Other if none)
  function file(site, { reason, details, email, ip }) {
    db.prepare('INSERT INTO reports (site, reason, details, reporter_email, ip, created_at) VALUES (?,?,?,?,?,?)')
      .run(site.username, String(reason || 'Other').slice(0, 60), details, String(email || '').trim().slice(0, 200), ip, Date.now());
    return mailAbuse('report', site.username, `${reason}\n\n${details}`);
  }

  // the phishing check's flag: one open Auto-flag per Site at a time, so a Site saving many suspect pages mails once
  function autoFlag(site, details) {
    if (db.prepare("SELECT 1 FROM reports WHERE site = ? AND reason = 'Auto-flag' AND status = 'open'").get(site.username)) return;
    db.prepare("INSERT INTO reports (site, reason, details, created_at) VALUES (?, 'Auto-flag', ?, ?)").run(site.username, details, Date.now());
    mailAbuse('auto-flag', site.username, details);
  }

  // page n of the open reports, newest first, kept within the pages there are, and how many are open in all
  function open(n) {
    const count = db.prepare("SELECT COUNT(*) n FROM reports WHERE status = 'open'").get().n;
    const { page, pages } = U.pageOf(count, n);
    const rows = db.prepare(`SELECT * FROM reports WHERE status = 'open' ORDER BY id DESC LIMIT ${PER_PAGE} OFFSET ${(page - 1) * PER_PAGE}`).all();
    return { rows, page, pages, count };
  }

  // closes one open report and returns it, or null when there is no open report with that id; a caller's
  // transaction around it (the admin log) commits with it
  function close(id) {
    const r = db.prepare("SELECT * FROM reports WHERE id = ? AND status = 'open'").get(Number(id) || 0);
    if (!r) return null;
    db.prepare("UPDATE reports SET status = 'closed' WHERE id = ?").run(r.id);
    return r;
  }

  // every report on a Site, for its take-down
  const closeFor = (site) => db.prepare("UPDATE reports SET status = 'closed' WHERE site = ?").run(site.username);
  // a renamed Site's reports follow it
  const rename = (from, to) => db.prepare('UPDATE reports SET site = ? WHERE site = ?').run(to, from);
  const sweep = () => db.prepare('UPDATE reports SET ip = NULL WHERE ip IS NOT NULL AND created_at < ?').run(Date.now() - IP_KEEP);

  return { file, autoFlag, open, close, closeFor, rename, sweep };
}

module.exports = { createReports };
