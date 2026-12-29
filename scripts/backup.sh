#!/bin/sh
# Nightly backup of ./data into ./backups/latest: a consistent copy of the SQLite database plus every member's
# files, screenshots and file history. Run from the host, next to docker-compose.yml. scripts/install.sh adds
# this crontab line (03:15 every night):
#   15 3 * * * /srv/puppypad/scripts/backup.sh >> /srv/puppypad/backups/backup.log 2>&1
# There is one copy, brought up to date by rsync, so each night only writes what changed. Older versions of
# members' text files live in data/history, which the copy includes.
# To copy it off this server, install rclone, configure a remote (Backblaze B2, Cloudflare R2, S3, ...) and set
# BACKUP_REMOTE (in .env or the environment), e.g. "b2:my-bucket/puppypad". The remote mirrors latest/ and
# keeps whatever each night changed or deleted in old/<date> for 14 days.
# One backup at a time (cron, the installer's pre-upgrade backup, by hand): a run holds .upgrade/backup.lock
# from the database copy to the end of the remote sync. A run that finds it held waits up to BACKUP_LOCK_WAIT
# seconds (default 3600, longer than a backup with its sync), then fails rather than skip, so the installer stops.
set -eu
cd "$(dirname "$0")/.."
mkdir -p .upgrade
exec 7>.upgrade/backup.lock
lock_wait=${BACKUP_LOCK_WAIT:-3600}
case "$lock_wait" in *[!0-9]*|'') lock_wait=3600 ;; esac # a typo would make flock fail, which reads as another backup running
flock -w "$lock_wait" 7 || { echo "another backup is still running after ${lock_wait}s; no backup was taken" >&2; exit 1; }
# cron doesn't load .env, so read BACKUP_REMOTE and SITES_SEPARATE_MOUNT from it unless set by the caller
if [ -z "${BACKUP_REMOTE:-}" ] && [ -f .env ]; then
  BACKUP_REMOTE=$(sed -n 's/^BACKUP_REMOTE=//p' .env | tail -n 1 | tr -d "\"'\r")
fi
# An empty caller value means single disk, so only an unset variable falls back to .env.
if [ "${SITES_SEPARATE_MOUNT+x}" != x ] && [ -f .env ]; then
  SITES_SEPARATE_MOUNT=$(sed -n 's/^[[:blank:]]*SITES_SEPARATE_MOUNT[[:blank:]]*=//p' .env | tail -n 1 |
    sed -e 's/[[:space:]][[:space:]]*#.*$//' -e 's/^[[:space:]]*//;s/[[:space:]]*$//' |
    sed -e "s/^'\([01]*\)'$/\1/" -e 's/^"\([01]*\)"$/\1/')
fi
case "${SITES_SEPARATE_MOUNT:-}" in
  ''|0|1) ;;
  *) echo "invalid SITES_SEPARATE_MOUNT: use 1 for a separate mount, or leave it empty (or 0) for a single disk; no backup was taken" >&2; exit 1 ;;
esac
stamp=$(date -u +%Y%m%d-%H%M)
mkdir -p backups/latest

# Copying puppypad.db while the app writes to it can give a broken file. SQLite's online backup can't.
# A throwaway container from the app's image, not exec, so this also works while the app is down (an upgrade that fixes it backs up first)
docker compose run --rm -T --no-deps app node -e "require('better-sqlite3')('/data/puppypad.db').backup('/data/backup.db').then(() => console.log('database copied'))"

# rsync exits 24 when a file vanished while it ran (a member deleting one): the copy is still whole. Other errors are real.
# SITES_SEPARATE_MOUNT=1: data/sites is a separate mount with its own backup (e.g. object storage behind JuiceFS), so
# it is left out; rsyncing it would copy the whole mount onto this disk. Any backups/latest/sites from before stays as
# it is (rsync --delete only touches what it copies), so remove it by hand once the mount's own backup is proven.
# TODO(#177): back up the mount's metadata here (e.g. `juicefs dump`) before the rsync; it is not part of this script yet.
if [ "${SITES_SEPARATE_MOUNT:-}" = 1 ]; then
  src="data/backup.db data/shots"
  echo "data/sites is a separate mount (SITES_SEPARATE_MOUNT=1): not copied"
else
  src="data/backup.db data/sites data/shots"
fi
[ -d data/history ] && src="$src data/history" # made by the app once it runs a release with file history
# shellcheck disable=SC2086 # the paths have no spaces
rsync -a --delete $src backups/latest/ || [ $? -eq 24 ]
# data/ belongs to the app's user (uid 1000), so remove the copy from inside a container
docker compose run --rm -T --no-deps app rm -f /data/backup.db
echo "updated backups/latest"
rm -f backups/puppypad-*.tar.gz # the full archives made before latest/ took over

if [ -n "${BACKUP_REMOTE:-}" ]; then
  rclone sync backups/latest "$BACKUP_REMOTE/latest" --backup-dir "$BACKUP_REMOTE/old/$stamp"
  # moved files keep their own dates, so old/ rolls over by the night in each folder's name, not by --min-age
  cutoff=$(date -u -d '14 days ago' +%Y%m%d-%H%M)
  rclone lsf --dirs-only "$BACKUP_REMOTE/old" 2>/dev/null | tr -d / | awk -v c="$cutoff" '$0 < c' | while read -r d; do rclone purge "$BACKUP_REMOTE/old/$d"; done
  rclone delete "$BACKUP_REMOTE" --include '/puppypad-*.tar.gz' --min-age 14d # archives from before latest/
  echo "synced to $BACKUP_REMOTE"
fi
