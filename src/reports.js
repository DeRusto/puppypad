// Reports: the moderation queue (GLOSSARY.md). Every read and write of the reports table lives here: a visitor's
// report, the phishing check's Auto-flag, the /admin queue, closing, take-down, rename and the IP sweep. Callers hand
// in a Site's row and plain values, never req or res. A report belongs to its Site by id (site_id; ids are never
// reused) and keeps the name as text for history. A rename moves the name along; a deleted Site's open reports become
// orphaned, so a new Site that later claims the name starts with none of them.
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
    db.prepare('INSERT INTO reports (site, site_id, reason, details, reporter_email, ip, created_at) VALUES (?,?,?,?,?,?,?)')
      .run(site.username, site.id, String(reason || 'Other').slice(0, 60), details, String(email || '').trim().slice(0, 200), ip, Date.now());
    return mailAbuse('report', site.username, `${reason}\n\n${details}`);
  }

  // the phishing check's flag: one open Auto-flag per Site at a time, so a Site saving many suspect pages mails once
  function autoFlag(site, details) {
    if (db.prepare("SELECT 1 FROM reports WHERE site_id = ? AND reason = 'Auto-flag' AND status = 'open'").get(site.id)) return;
    db.prepare("INSERT INTO reports (site, site_id, reason, details, created_at) VALUES (?, ?, 'Auto-flag', ?, ?)").run(site.username, site.id, details, Date.now());
    mailAbuse('auto-flag', site.username, details);
  }

  // page n of the open reports, newest first, kept within the pages there are, and how many are open in all.
  // Include unassigned legacy reports. Only a matching Site id supplies a live name to link or act on.
  function open(n) {
    const count = db.prepare("SELECT COUNT(*) n FROM reports WHERE status = 'open'").get().n;
    const { page, pages } = U.pageOf(count, n);
    const rows = db.prepare(`SELECT r.*, u.username live FROM reports r LEFT JOIN users u ON u.id = r.site_id
      WHERE r.status = 'open' ORDER BY r.id DESC LIMIT ${PER_PAGE} OFFSET ${(page - 1) * PER_PAGE}`).all();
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

  // every open report on a Site, for its take-down
  const closeFor = (site) => db.prepare("UPDATE reports SET status = 'closed' WHERE site_id = ? AND status = 'open'").run(site.id);
  // the open reports on Sites being deleted, kept as history; called in the transaction that deletes them
  const orphan = (sites) => { for (const s of sites) db.prepare("UPDATE reports SET status = 'orphaned' WHERE site_id = ? AND status = 'open'").run(s.id); };
  // a renamed Site's reports follow it to its new name
  const rename = (site, to) => db.prepare('UPDATE reports SET site = ? WHERE site_id = ?').run(to, site.id);
  const sweep = () => db.prepare('UPDATE reports SET ip = NULL WHERE ip IS NOT NULL AND created_at < ?').run(Date.now() - IP_KEEP);

  return { file, autoFlag, open, close, closeFor, orphan, rename, sweep };
}

module.exports = { createReports };
