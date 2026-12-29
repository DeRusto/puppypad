const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { execFile } = require('child_process');

// scripts/install.sh checks the app with a node one-liner inside the container. It also has to pass against
// releases up to v0.1.0, which only answer /healthz when Host is the public hostname, so run it against a
// server that behaves that way.
const probe = fs.readFileSync(path.join(__dirname, '../scripts/install.sh'), 'utf8').match(/node -e "(require\('http'\)[^"]*)"/)[1];

const run = (port, env) => new Promise((resolve) => {
  execFile(process.execPath, ['-e', probe.replace('port: 3000', `port: ${port}`)], { env: { ...process.env, ...env } }, (err) => resolve(err ? err.code : 0));
});

test('installer health probe sends the public hostname and only passes on 200', async () => {
  let status = 200;
  const server = http.createServer((req, res) => {
    res.statusCode = req.url === '/healthz' && req.headers.host === 'pad.example' ? status : 404;
    res.end();
  });
  await new Promise((r) => server.listen(0, 'localhost', r));
  const { port } = server.address();
  try {
    assert.equal(await run(port, { BASE_URL: 'https://pad.example' }), 0);
    assert.equal(await run(port, { BASE_URL: 'https://other.example' }), 1);
    status = 503;
    assert.equal(await run(port, { BASE_URL: 'https://pad.example' }), 1);
  } finally {
    server.close();
  }
  assert.equal(await run(port, { BASE_URL: 'https://pad.example' }), 1); // nothing listening
});

// The rest drive the real scripts in a temp folder, with stand-ins for docker, crontab and rclone on PATH
// and releases served from disk through UPGRADE_GITHUB_URL, so they never touch Docker, cron or GitHub.
const { execFileSync, spawnSync } = require('child_process');
const os = require('os');
const REPO = path.join(__dirname, '..');
const sh = (file, body) => { fs.writeFileSync(file, `#!/bin/sh\n${body}\n`); fs.chmodSync(file, 0o755); };

function sandbox() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'puppypad-install-'));
  const root = path.join(tmp, 'srv');
  const bin = path.join(tmp, 'bin');
  const web = path.join(tmp, 'web');
  fs.mkdirSync(root);
  fs.mkdirSync(bin);
  const log = path.join(tmp, 'docker.log');
  // docker: the new release never comes up (`up` fails while .env names v0.0.2); the database copy is a file
  // each line ends with the release .env names at that moment, [v0.0.2], to show which image a command runs with
  sh(path.join(bin, 'docker'), `echo "$* [$(sed -n 's/^PUPPYPAD_VERSION=//p' .env 2>/dev/null)]" >> ${log}
case "$*" in
  *"compose up"*) ! grep -q '^PUPPYPAD_VERSION=v0.0.2$' .env ;;
  *"user_version"*) cat data/user_version 2>/dev/null || echo 0 ;;
  *"schema.js down"*) [ ! -f data/down_fails ] ;;
  *"backup('/data/backup.db')"*) touch data/backup.db ;;
  *"rm -f /data/backup.db"*) rm -f data/backup.db ;;
  *"config --services"*) echo app; echo caddy ;;
  *"ps --status running --services"*) echo app; [ -f data/caddy_down ] || echo caddy ;;
  *) exit 0 ;;
esac`);
  sh(path.join(bin, 'sleep'), 'exit 0'); // the installer's waits between looks at the services
  sh(path.join(bin, 'crontab'), `if [ "$1" = -l ]; then cat ${tmp}/crontab 2>/dev/null; else cat > ${tmp}/crontab; fi`);
  sh(path.join(bin, 'rclone'), `echo "rclone $*" >> ${log}`);
  // a release is the bundle make-bundle.sh would build, with VERSION and docker-compose.yml marking which one it is;
  // schema writes its SCHEMA file (none: an older release), installer replaces its scripts/install.sh
  const release = (tag, { schema, installer } = {}) => {
    const stage = path.join(tmp, `stage-${tag}`);
    fs.mkdirSync(path.join(stage, 'scripts'), { recursive: true });
    for (const f of ['.env.example', '.env.caddy.example', 'Caddyfile', 'README.md', 'LICENSE']) fs.copyFileSync(path.join(REPO, f), path.join(stage, f));
    for (const f of ['install.sh', 'backup.sh', 'upgrade-watch.sh']) fs.copyFileSync(path.join(REPO, 'scripts', f), path.join(stage, 'scripts', f));
    fs.writeFileSync(path.join(stage, 'docker-compose.yml'), `# ${tag}\n`);
    fs.writeFileSync(path.join(stage, 'VERSION'), `${tag}\n`);
    if (schema !== undefined) fs.writeFileSync(path.join(stage, 'SCHEMA'), `${schema}\n`);
    if (installer) sh(path.join(stage, 'scripts/install.sh'), installer);
    if (tag === 'v0.0.2') fs.writeFileSync(path.join(stage, 'ADDED.txt'), 'new in v0.0.2\n');
    const out = path.join(web, 'DeRusto/puppypad/releases/download', tag);
    fs.mkdirSync(out, { recursive: true });
    execFileSync('tar', ['-czf', path.join(out, `puppypad-${tag}.tar.gz`), '-C', stage, '.']);
    execFileSync('sh', ['-c', `sha256sum puppypad-${tag}.tar.gz > SHA256SUMS`], { cwd: out });
  };
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, UPGRADE_GITHUB_URL: `file://${web}`, UPGRADE_REPO: 'DeRusto/puppypad' };
  const run = (cmd, args, extra = {}, input) => spawnSync(cmd, args, { cwd: root, env: { ...env, ...extra }, encoding: 'utf8', input });
  // a first install is piped into sh, as the README's curl line does
  const fresh = (tag) => run('sh', ['-s', tag], {}, fs.readFileSync(path.join(REPO, 'scripts/install.sh')));
  // the docker commands run so far, one per line, and the data folders backup.sh copies
  const docker = () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean);
  const data = () => { for (const d of ['data/sites', 'data/shots']) fs.mkdirSync(path.join(root, d), { recursive: true }); };
  return { tmp, root, bin, log, release, run, fresh, docker, data, read: (f) => fs.readFileSync(path.join(root, f), 'utf8') };
}

test('installer: a first install refuses a folder that holds other files', () => {
  const s = sandbox();
  s.release('v0.0.1');
  fs.writeFileSync(path.join(s.root, 'README.md'), 'mine');
  const r = s.fresh('v0.0.1');
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /run this in an empty folder/);
  assert.equal(s.read('README.md'), 'mine');
});

test('backup: SITES_SEPARATE_MOUNT=1 leaves data/sites out and keeps the earlier local site backup; unset copies it', () => {
  const s = sandbox();
  s.release('v0.0.1');
  assert.equal(s.fresh('v0.0.1').status, 0);
  s.data();
  fs.mkdirSync(path.join(s.root, 'data/history/1.git'), { recursive: true });
  fs.mkdirSync(path.join(s.root, 'data/sites/pup'), { recursive: true });
  fs.writeFileSync(path.join(s.root, 'data/sites/pup/index.html'), 'mounted bucket');
  fs.writeFileSync(path.join(s.root, 'data/shots/pup.jpg'), 'shot');
  // single disk: the sites come along, as always
  let b = s.run('scripts/backup.sh', []);
  assert.equal(b.status, 0, b.stdout + b.stderr);
  assert.equal(s.read('backups/latest/sites/pup/index.html'), 'mounted bucket');
  // separate mount, flag from the environment: not copied, earlier copy kept, everything else still current
  fs.writeFileSync(path.join(s.root, 'data/sites/pup/index.html'), 'changed');
  fs.writeFileSync(path.join(s.root, 'data/shots/pup.jpg'), 'shot2');
  b = s.run('scripts/backup.sh', [], { SITES_SEPARATE_MOUNT: '1' });
  assert.equal(b.status, 0, b.stdout + b.stderr);
  assert.match(b.stdout, /separate mount/);
  assert.equal(s.read('backups/latest/sites/pup/index.html'), 'mounted bucket');
  assert.equal(s.read('backups/latest/shots/pup.jpg'), 'shot2');
  assert.ok(fs.existsSync(path.join(s.root, 'backups/latest/backup.db')));
  assert.ok(fs.existsSync(path.join(s.root, 'backups/latest/history/1.git')));
  // a fresh backup with the flag in .env (cron has no environment): sites never appear
  fs.rmSync(path.join(s.root, 'backups/latest'), { recursive: true });
  fs.appendFileSync(path.join(s.root, '.env'), 'SITES_SEPARATE_MOUNT=1\n');
  b = s.run('scripts/backup.sh', []);
  assert.equal(b.status, 0, b.stdout + b.stderr);
  assert.ok(!fs.existsSync(path.join(s.root, 'backups/latest/sites')));
  assert.equal(s.read('backups/latest/shots/pup.jpg'), 'shot2');
});

// Run the same copy command an operator uses, against real files and real rsync.
const restoreCopy = fs.readFileSync(path.join(REPO, 'README.md'), 'utf8')
  .split('## Backups\n')[1].split('\n## ')[0].match(/```sh\n([\s\S]+?)\n```/)[1];

for (const { name, backupHasSites, flagInEnv, flagInDotenv } of [
  { name: 'a backup without sites leaves separate site files intact', flagInEnv: true },
  { name: 'a stale backup leaves separate site files intact', backupHasSites: true, flagInDotenv: true },
  { name: 'a single-disk restore replaces site files from the backup', backupHasSites: true },
]) {
  test(`restore: ${name}`, (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'puppypad-restore-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const write = (file, contents) => {
      const absolute = path.join(root, file);
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.writeFileSync(absolute, contents);
    };
    const read = (file) => {
      const absolute = path.join(root, file);
      return fs.existsSync(absolute) ? fs.readFileSync(absolute, 'utf8') : null;
    };
    write('backups/latest/backup.db', 'database from backup');
    if (backupHasSites) write('backups/latest/sites/pup/index.html', 'old backup');
    write('data/sites/pup/index.html', 'newer live content');
    write('data/sites/pup/new.html', 'only on the live site');
    write('data/obsolete.txt', 'absent from backup');
    if (flagInDotenv) write('.env', 'SITES_SEPARATE_MOUNT="1"\n');

    const env = { ...process.env };
    delete env.SITES_SEPARATE_MOUNT;
    if (flagInEnv) env.SITES_SEPARATE_MOUNT = '1';
    const result = spawnSync('sh', ['-ec', restoreCopy], { cwd: root, env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(read('data/backup.db'), 'database from backup');
    assert.equal(read('data/obsolete.txt'), null);
    const separate = flagInEnv || flagInDotenv;
    assert.equal(read('data/sites/pup/index.html'), separate ? 'newer live content' : 'old backup');
    assert.equal(read('data/sites/pup/new.html'), separate ? 'only on the live site' : null);
  });
}

test('installer: an upgrade that does not come up puts every file and .env value back; backups ride through', () => {
  const s = sandbox();
  s.release('v0.0.1');
  s.release('v0.0.2');
  const first = s.fresh('v0.0.1');
  assert.equal(first.status, 0, first.stdout + first.stderr);
  fs.mkdirSync(path.join(s.root, 'data/sites/pup'), { recursive: true });
  fs.mkdirSync(path.join(s.root, 'data/shots'));
  fs.writeFileSync(path.join(s.root, 'data/sites/pup/index.html'), 'hi');
  // rsync reporting a file vanished while it ran (exit 24) must not stop the backup or the upgrade
  const realRsync = execFileSync('sh', ['-c', 'command -v rsync'], { encoding: 'utf8' }).trim();
  sh(path.join(s.bin, 'rsync'), `${realRsync} "$@" || exit; exit 24`);
  const up = s.run('scripts/install.sh', ['v0.0.2']);
  assert.equal(up.status, 1, up.stdout + up.stderr);
  assert.match(up.stdout, /did not come up healthy; going back/);
  assert.match(up.stdout, /v0\.0\.2 could not be started; went back to v0\.0\.1\n$/);
  assert.equal(s.read('docker-compose.yml'), '# v0.0.1\n');
  assert.equal(s.read('VERSION'), 'v0.0.1\n');
  assert.match(s.read('.env'), /^PUPPYPAD_VERSION=v0.0.1$/m);
  assert.ok(!fs.existsSync(path.join(s.root, 'ADDED.txt')));
  assert.equal(s.read('backups/latest/sites/pup/index.html'), 'hi');
  assert.ok(fs.existsSync(path.join(s.root, 'backups/latest/backup.db')));
  assert.ok(!fs.existsSync(path.join(s.root, 'data/backup.db')));
  // the database copy runs in a throwaway container, so it works while the app is down
  assert.match(fs.readFileSync(s.log, 'utf8'), /compose run --rm -T --no-deps app node/);
  assert.doesNotMatch(fs.readFileSync(s.log, 'utf8'), /compose exec -T app (node -e "require\('better|rm)/);
  // neither release has a schema, so the database is left alone
  assert.doesNotMatch(fs.readFileSync(s.log, 'utf8'), /schema\.js/);

  // one copy, kept current: deleted files and old full archives go, history comes along, and the remote mirrors it
  fs.writeFileSync(path.join(s.root, 'backups/puppypad-20000101-0315.tar.gz'), '');
  fs.rmSync(path.join(s.root, 'data/sites/pup/index.html'));
  fs.mkdirSync(path.join(s.root, 'data/history/1.git'), { recursive: true });
  const b = s.run('scripts/backup.sh', [], { BACKUP_REMOTE: 'r:bucket' });
  assert.equal(b.status, 0, b.stdout + b.stderr);
  assert.deepEqual(fs.readdirSync(path.join(s.root, 'backups')).sort(), ['latest']);
  assert.ok(!fs.existsSync(path.join(s.root, 'backups/latest/sites/pup/index.html')));
  assert.ok(fs.existsSync(path.join(s.root, 'backups/latest/history/1.git')));
  assert.match(fs.readFileSync(s.log, 'utf8'), /rclone sync backups\/latest r:bucket\/latest --backup-dir r:bucket\/old\/\d{8}-\d{4}/);

  // the watcher runs the installer only for the newest release it found itself, never for what the app asks
  sh(path.join(s.root, 'scripts/install.sh'), 'echo "$1" > ran');
  fs.writeFileSync(path.join(s.root, '.upgrade/latest'), 'v0.0.3\n');
  fs.writeFileSync(path.join(s.root, '.upgrade/checked_at'), `${Math.floor(Date.now() / 1000)}\n`);
  const watch = (request) => {
    fs.writeFileSync(path.join(s.root, 'data/upgrade/request'), `${request}\n`);
    return s.run('scripts/upgrade-watch.sh', []);
  };
  assert.match(watch('upgrade v0.0.2').stdout, /ignored a request/);
  assert.ok(!fs.existsSync(path.join(s.root, 'ran')));
  assert.equal(watch('upgrade v0.0.3').status, 0);
  assert.equal(s.read('ran'), 'v0.0.3\n');
});

test('installer and watcher take one lock: each blocks the other, and the watcher hands it to its installer', () => {
  const s = sandbox();
  s.release('v0.0.1');
  assert.equal(s.fresh('v0.0.1').status, 0);
  // another process holding the lock, as a manual install (or a watcher-started one whose watcher died) would
  const held = (cmd, args, extra) => s.run('flock', ['.upgrade/upgrade.lock', cmd, ...args], extra);

  const manual = held('scripts/install.sh', ['v0.0.1']);
  assert.equal(manual.status, 1, manual.stdout + manual.stderr);
  assert.match(manual.stdout, /another upgrade is already running/);

  // the installer the watcher starts says whether it got the env var and finds the lock held for it
  sh(path.join(s.root, 'scripts/install.sh'), '[ "$PUPPYPAD_UPGRADE_LOCKED" = 1 ] && ! flock -n .upgrade/upgrade.lock true && echo "$1" > ran');
  fs.writeFileSync(path.join(s.root, '.upgrade/latest'), 'v0.0.3\n');
  fs.writeFileSync(path.join(s.root, '.upgrade/checked_at'), `${Math.floor(Date.now() / 1000)}\n`);
  fs.writeFileSync(path.join(s.root, '.upgrade/status'), 'running\n');
  fs.writeFileSync(path.join(s.root, 'data/upgrade/request'), 'upgrade v0.0.3\n');
  const blocked = held('scripts/upgrade-watch.sh', []);
  assert.equal(blocked.status, 0, blocked.stdout + blocked.stderr);
  assert.ok(!fs.existsSync(path.join(s.root, 'ran')));
  assert.equal(s.read('.upgrade/status'), 'running\n'); // a live install is not marked interrupted
  assert.equal(s.read('data/upgrade/request'), 'upgrade v0.0.3\n'); // still queued
  assert.match(s.read('data/upgrade/state'), /^status=running$/m); // and it still says it is alive
  assert.match(s.read('data/upgrade/state'), /^seen_at=\d+$/m);

  // nobody holds it: the leftover "running" was a dead run
  fs.renameSync(path.join(s.root, 'data/upgrade/request'), path.join(s.tmp, 'request'));
  assert.equal(s.run('scripts/upgrade-watch.sh', []).status, 0);
  assert.equal(s.read('.upgrade/status'), 'failed\n');
  assert.match(s.read('.upgrade/message'), /interrupted/);
  // and the queued request goes through, the installer running with the lock handed down
  fs.renameSync(path.join(s.tmp, 'request'), path.join(s.root, 'data/upgrade/request'));
  const watch = s.run('scripts/upgrade-watch.sh', []);
  assert.equal(watch.status, 0, watch.stdout + watch.stderr);
  assert.equal(s.read('ran'), 'v0.0.3\n');
  assert.equal(s.read('.upgrade/status'), 'ok\n');
});

test('installer: told the lock is inherited, it does not take it again', () => {
  const s = sandbox();
  s.release('v0.0.1');
  assert.equal(s.fresh('v0.0.1').status, 0);
  const r = s.run('flock', ['.upgrade/upgrade.lock', 'scripts/install.sh', 'v0.0.1'], { PUPPYPAD_UPGRADE_LOCKED: '1' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout, /another upgrade is already running/);
});

test('installer: going back after a failed upgrade says so when a service does not stay up', () => {
  const s = sandbox();
  s.release('v0.0.1');
  s.release('v0.0.2');
  assert.equal(s.fresh('v0.0.1').status, 0);
  s.data();
  fs.writeFileSync(path.join(s.root, 'data/caddy_down'), '');
  const up = s.run('scripts/install.sh', ['v0.0.2']);
  assert.equal(up.status, 1, up.stdout + up.stderr);
  const last = up.stdout.trim().split('\n').pop();
  assert.equal(last, 'went back to v0.0.1, but not every service is staying up; check docker compose ps and docker compose logs');
  assert.match(up.stdout, /not every service stayed up:/);
});

// the index of the first docker command matching re, after index `from`
const at = (lines, re, from = -1) => lines.findIndex((l, i) => i > from && re.test(l));
const DOWN = (n, tag) => new RegExp(`^compose run --rm -T --no-deps app node src/schema\\.js down ${n} \\[${tag}\\]$`);

test('installer: a failed upgrade to a newer schema puts the database back with the new image before the old release starts', () => {
  const s = sandbox();
  s.release('v0.0.1');
  s.release('v0.0.2', { schema: 1 });
  assert.equal(s.fresh('v0.0.1').status, 0);
  s.data();
  const up = s.run('scripts/install.sh', ['v0.0.2']);
  assert.equal(up.status, 1, up.stdout + up.stderr);
  assert.match(up.stdout, /putting the database back to schema 0/);
  const d = s.docker();
  const failed = at(d, /^compose up -d --remove-orphans \[v0\.0\.2\]$/);
  const stop = at(d, /^compose stop app \[v0\.0\.2\]$/, failed);
  const down = at(d, DOWN(0, 'v0.0.2'), stop);
  const back = at(d, /^compose up -d --remove-orphans \[v0\.0\.1\]$/, down);
  assert.ok(failed >= 0 && stop > failed && down > stop && back > down, d.join('\n'));
  assert.equal(s.read('VERSION'), 'v0.0.1\n');
  assert.ok(!fs.existsSync(path.join(s.root, 'SCHEMA')));
});

test('installer: moving to an older schema keeps control, backs up and puts the database back before switching', () => {
  const s = sandbox();
  s.release('v0.0.1', { installer: 'echo "handed over to the v0.0.1 installer"; exit 7' });
  s.release('v0.0.3', { schema: 1 });
  assert.equal(s.fresh('v0.0.3').status, 0);
  assert.equal(s.read('SCHEMA'), '1\n');
  s.data();
  const down = s.run('scripts/install.sh', ['v0.0.1']);
  assert.equal(down.status, 0, down.stdout + down.stderr);
  assert.doesNotMatch(down.stdout, /handed over/);
  const d = s.docker();
  const backup = at(d, /backup\('\/data\/backup\.db'\).* \[v0\.0\.3\]$/);
  const stop = at(d, /^compose stop app \[v0\.0\.3\]$/, backup);
  const migrate = at(d, DOWN(0, 'v0.0.3'), stop);
  const start = at(d, /^compose up -d --remove-orphans \[v0\.0\.1\]$/, migrate);
  assert.ok(backup >= 0 && stop > backup && migrate > stop && start > migrate, d.join('\n'));
  assert.equal(s.read('VERSION'), 'v0.0.1\n');
  assert.ok(!fs.existsSync(path.join(s.root, 'SCHEMA'))); // v0.0.1 has none, so the next upgrade compares against 0
});

test('installer: an upgrade still hands over to the new release installer', () => {
  const s = sandbox();
  s.release('v0.0.1');
  s.release('v0.0.3', { schema: 1, installer: 'echo "handed over to the v0.0.3 installer: $1"' });
  assert.equal(s.fresh('v0.0.1').status, 0);
  const up = s.run('scripts/install.sh', ['v0.0.3']);
  assert.equal(up.status, 0, up.stdout + up.stderr);
  assert.match(up.stdout, /handed over to the v0\.0\.3 installer: v0\.0\.3/);
});

test('installer: after an upgrade that died before writing SCHEMA, going back still reads the schema from the database', () => {
  const s = sandbox();
  s.release('v0.0.1');
  s.release('v0.0.3', { schema: 1 });
  assert.equal(s.fresh('v0.0.1').status, 0);
  s.release('v0.0.1', { installer: 'echo "handed over to the v0.0.1 installer"; exit 7' }); // republished: a handover would show
  s.data();
  // what an upgrade to v0.0.3 killed after `compose up` leaves: its files and images in place, the database
  // moved on by its app, but no SCHEMA file and the old VERSION
  fs.writeFileSync(path.join(s.root, 'data/user_version'), '1\n');
  fs.writeFileSync(path.join(s.root, '.env'), s.read('.env').replace(/^PUPPYPAD_VERSION=.*$/m, 'PUPPYPAD_VERSION=v0.0.3'));
  assert.ok(!fs.existsSync(path.join(s.root, 'SCHEMA')));
  const back = s.run('scripts/install.sh', ['v0.0.1']);
  assert.equal(back.status, 0, back.stdout + back.stderr);
  assert.doesNotMatch(back.stdout, /handed over/);
  const d = s.docker();
  const migrate = at(d, DOWN(0, 'v0.0.3'));
  const start = at(d, /^compose up -d --remove-orphans \[v0\.0\.1\]$/, migrate);
  assert.ok(migrate >= 0 && start > migrate, d.join('\n'));
});

test('installer: when the database cannot be put back after a failed upgrade, the older release is not started on it', () => {
  const s = sandbox();
  s.release('v0.0.1');
  s.release('v0.0.2', { schema: 1 });
  assert.equal(s.fresh('v0.0.1').status, 0);
  s.data();
  fs.writeFileSync(path.join(s.root, 'data/down_fails'), '');
  const up = s.run('scripts/install.sh', ['v0.0.2']);
  assert.equal(up.status, 1, up.stdout + up.stderr);
  assert.match(up.stdout, /could not put the database back/);
  const d = s.docker();
  assert.ok(at(d, DOWN(0, 'v0.0.2')) >= 0, d.join('\n'));
  assert.equal(at(d, /^compose up .*\[v0\.0\.1\]$/), -1, d.join('\n'));
  // left as the failed attempt: the next run of the installer starts from it and tries the step back again
  assert.ok(fs.existsSync(path.join(s.root, '.upgrade/prev.env')));
  assert.equal(s.read('VERSION'), 'v0.0.1\n');
});

// holds .upgrade/backup.lock the way another backup.sh run would, until release() is called
const holdBackupLock = async (root) => {
  fs.mkdirSync(path.join(root, '.upgrade'), { recursive: true });
  const p = require('child_process').spawn('sh', ['-c', 'exec 7>.upgrade/backup.lock; flock 7; echo held; read x'], { cwd: root, stdio: ['pipe', 'pipe', 'inherit'] });
  await new Promise((r) => p.stdout.once('data', r));
  return () => new Promise((r) => { p.once('exit', r); p.stdin.end(); });
};
const backupSandbox = () => {
  const s = sandbox();
  fs.mkdirSync(path.join(s.root, 'scripts'));
  fs.copyFileSync(path.join(REPO, 'scripts/backup.sh'), path.join(s.root, 'scripts/backup.sh'));
  s.data();
  return s;
};

for (const { name, flag, caller, separate } of [
  { name: 'trailing whitespace', flag: '1 ', separate: true },
  { name: 'inline comment', flag: '1 # separate mount', separate: true },
  { name: 'quoted value and comment', flag: '"1" # separate mount', separate: true },
  { name: 'single-quoted value', flag: "'1'", separate: true },
  { name: 'explicit empty environment overrides dotenv', flag: '1', caller: '', separate: false },
  { name: 'zero environment overrides dotenv', flag: '1', caller: '0', separate: false },
]) {
  test(`backup: reads SITES_SEPARATE_MOUNT correctly (${name})`, (t) => {
    const s = backupSandbox();
    t.after(() => fs.rmSync(s.tmp, { recursive: true, force: true }));
    fs.writeFileSync(path.join(s.root, '.env'), `SITES_SEPARATE_MOUNT=${flag}\n`);
    fs.writeFileSync(path.join(s.root, 'data/sites/index.html'), 'site');
    fs.writeFileSync(path.join(s.root, 'data/shots/pup.jpg'), 'shot');
    const b = s.run('scripts/backup.sh', [], { SITES_SEPARATE_MOUNT: caller, BACKUP_REMOTE: '' });
    assert.equal(b.status, 0, b.stdout + b.stderr);
    assert.equal(fs.existsSync(path.join(s.root, 'backups/latest/sites')), !separate);
    assert.equal(s.read('backups/latest/shots/pup.jpg'), 'shot');
    assert.ok(fs.existsSync(path.join(s.root, 'backups/latest/backup.db')));
  });
}

test('backup: an invalid SITES_SEPARATE_MOUNT value fails before copying anything', (t) => {
  const s = backupSandbox();
  t.after(() => fs.rmSync(s.tmp, { recursive: true, force: true }));
  fs.writeFileSync(path.join(s.root, '.env'), 'SITES_SEPARATE_MOUNT=11\n');
  const b = s.run('scripts/backup.sh', [], { SITES_SEPARATE_MOUNT: undefined, BACKUP_REMOTE: '' });
  assert.notEqual(b.status, 0, b.stdout + b.stderr);
  assert.match(b.stderr, /SITES_SEPARATE_MOUNT/);
  assert.ok(!fs.existsSync(s.log));
  assert.ok(!fs.existsSync(path.join(s.root, 'backups/latest')));
});

test('backup: a run that finds another backup in progress waits for it, then backs up', async () => {
  const s = backupSandbox();
  const release = await holdBackupLock(s.root);
  const p = require('child_process').spawn('scripts/backup.sh', [], { cwd: s.root, env: { ...process.env, PATH: `${s.bin}:${process.env.PATH}` } });
  let out = '';
  p.stdout.on('data', (d) => { out += d; });
  p.stderr.on('data', (d) => { out += d; });
  const exited = new Promise((r) => p.once('exit', r));
  await new Promise((r) => setTimeout(r, 500));
  assert.ok(!fs.existsSync(s.log), 'nothing runs while the other backup holds the lock');
  await release();
  assert.equal(await exited, 0, out);
  assert.ok(fs.existsSync(path.join(s.root, 'backups/latest/backup.db')));
});

test('backup: a run that waits past the timeout fails without running any step', async () => {
  const s = backupSandbox();
  const release = await holdBackupLock(s.root);
  try {
    const b = s.run('scripts/backup.sh', [], { BACKUP_LOCK_WAIT: '1', BACKUP_REMOTE: 'r:bucket' });
    assert.notEqual(b.status, 0, b.stdout + b.stderr);
    assert.match(b.stderr, /another backup is still running/);
    assert.ok(!fs.existsSync(s.log), 'no docker or rclone step ran');
    assert.ok(!fs.existsSync(path.join(s.root, 'backups/latest')));
  } finally {
    await release();
  }
});

test('installer: an upgrade whose backup times out on another backup stops before switching', async () => {
  const s = sandbox();
  s.release('v0.0.1');
  s.release('v0.0.2');
  assert.equal(s.fresh('v0.0.1').status, 0);
  s.data();
  const release = await holdBackupLock(s.root);
  try {
    const up = s.run('scripts/install.sh', ['v0.0.2'], { BACKUP_LOCK_WAIT: '1' });
    assert.notEqual(up.status, 0, up.stdout + up.stderr);
    assert.match(up.stderr, /another backup is still running/);
    assert.equal(s.read('VERSION'), 'v0.0.1\n');
    assert.equal(s.read('docker-compose.yml'), '# v0.0.1\n');
    assert.ok(!fs.existsSync(path.join(s.root, 'ADDED.txt')));
    assert.equal(at(s.docker(), /backup\('\/data\/backup\.db'\)/), -1);
  } finally {
    await release();
  }
});

// Step 2 on its own, through src/schema.js the way the installer runs it: blocked guestbook addresses move to
// guestbook_blocks on the way up and the newest 200 per Site go back to users.gb_ips on the way down
test('schema step 2: blocked guestbook addresses survive up and then down', () => {
  const Database = require('better-sqlite3');
  const schema = require('../src/schema');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'puppypad-schema2-'));
  const file = path.join(dir, 'puppypad.db');
  const many = Array.from({ length: 205 }, (_, i) => `10.3.0.${i}`);
  let db = new Database(file);
  // a database as schema 1 left it, with the users columns step 2 reads
  db.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT NOT NULL, login_id INTEGER, gb_ips TEXT NOT NULL DEFAULT '');
    PRAGMA user_version = 1;`);
  const put = db.prepare('INSERT INTO users (id, username, gb_ips) VALUES (?, ?, ?)');
  put.run(1, 'few', '10.0.0.1\n 10.0.0.2 \n\n10.0.0.1');
  put.run(2, 'many', many.join('\n'));
  put.run(3, 'none', '');
  const before = Date.now();
  schema.up(db);
  assert.equal(db.pragma('user_version', { simple: true }), 2);
  const blocks = (id) => db.prepare('SELECT ip, created_at FROM guestbook_blocks WHERE user_id = ? ORDER BY rowid').all(id);
  assert.deepEqual(blocks(1).map((b) => b.ip), ['10.0.0.1', '10.0.0.2']);
  assert.equal(blocks(2).length, 205);
  assert.ok(blocks(1).every((b) => b.created_at >= before)); // the 90 days count from the upgrade
  assert.deepEqual(db.prepare('SELECT gb_ips FROM users ORDER BY id').all().map((u) => u.gb_ips), ['', '', '']);
  db.prepare('INSERT INTO guestbook_blocks (user_id, ip, created_at) VALUES (3, ?, ?)').run('10.9.9.9', Date.now()); // blocked after the upgrade
  // expired but not swept yet: an older release would keep it for good, so it doesn't go back
  db.prepare('INSERT INTO guestbook_blocks (user_id, ip, created_at) VALUES (3, ?, ?)').run('10.8.8.8', Date.now() - 91 * 86400000);
  db.close();

  const out = execFileSync(process.execPath, [path.join(REPO, 'src/schema.js'), 'down', '1'], { env: { ...process.env, DATA_DIR: dir }, encoding: 'utf8' });
  assert.match(out, /database schema 2 -> 1/);
  db = new Database(file);
  assert.equal(db.pragma('user_version', { simple: true }), 1);
  const ips = (id) => db.prepare('SELECT gb_ips FROM users WHERE id = ?').get(id).gb_ips.split('\n');
  assert.deepEqual(ips(1), ['10.0.0.1', '10.0.0.2']);
  assert.deepEqual(ips(2), many.slice(-200)); // the newest 200
  assert.deepEqual(ips(3), ['10.9.9.9']);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM guestbook_blocks').get().n, 0);

  schema.up(db); // and up again
  assert.deepEqual(blocks(3).map((b) => b.ip), ['10.9.9.9']);
  assert.equal(blocks(2).length, 200);
  db.close();
});
