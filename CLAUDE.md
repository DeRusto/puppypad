## Agent skills

### Issue tracker

Issues live in GitHub Issues on DeRusto/puppypad. See `docs/agents/issue-tracker.md`.

### Triage labels

Default vocabulary: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.

## Testing

Use Node 22 for `npm ci` and `npm test`. For Herdr worktrees under a hidden directory, run the full suite from a clean Linux checkout outside hidden directories with Playwright Chromium, `jq`, and `rsync` installed. Express asset serving and the installer tests depend on that setup.
