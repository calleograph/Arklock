import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished } from 'vitest';

const scripts = path.resolve(import.meta.dirname, '../../scripts');
const dump = 'fixture';
const hash = createHash('sha256').update(dump).digest('hex');

// Real tar and sha256sum. GPG passes through a fixture, Docker only allows checks and a test database.
function fixture(dumpSha256: string | null, migrations: number | string = 0) {
  const dir = mkdtempSync(path.join(tmpdir(), 'arklock-backup-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const write = (name: string, value: string) =>
    writeFileSync(path.join(dir, name), value, { mode: 0o700 });
  write(
    'arklock.env',
    'COMPOSE_PROJECT_NAME=fixture\nDATA_ROOT=' + dir + '\nBACKUP_KEY_FILE=' + dir + '/key\n',
  );
  write('key', 'fixture');
  write('db.dump', dump);
  write(
    'manifest.json',
    JSON.stringify({ format: 1, appVersion: '1.0.0', migrations, dumpSha256 }, null, 2),
  );
  execFileSync('tar', ['-cf', 'bundle.bak.gpg', 'arklock.env', 'db.dump', 'manifest.json'], {
    cwd: dir,
  });
  write('gpg', '#!/bin/bash\necho unpack >> calls\ncat "${!#}"\n');
  write(
    'docker',
    `#!/bin/bash
case "$*" in
  *" ps -q db") echo running ;;
  *" pg_restore -l") echo list >> calls; cat >/dev/null ;;
  *"select datname from pg_database"*) ;;
  *"select pg_database_size"*) echo 128 ;;
  *"df -Pk"*) echo header; echo disk 1024 512 512 ;;
  *"CREATE DATABASE arklock_restore_test_"*) echo create >> calls ;;
  *"pg_restore -U arklock -d arklock_restore_test_"*) echo restore >> calls; cat >/dev/null ;;
  *"arklock_restore_test_"*"count(*) from users"*) echo 1 1 1 1 0 ;;
  *"DROP DATABASE IF EXISTS arklock_restore_test_"*) echo drop >> calls ;;
  *) echo unexpected >> calls; exit 1 ;;
esac
`,
  );
  const run = (script: string, ...args: string[]) =>
    spawnSync(
      'bash',
      [path.join(scripts, script), '--env', 'arklock.env', ...args, 'bundle.bak.gpg'],
      {
        cwd: dir,
        env: { PATH: dir + ':/usr/bin:/bin' },
        encoding: 'utf8',
      },
    );
  return {
    run,
    calls: () => readFileSync(path.join(dir, 'calls'), 'utf8').trim().split('\n'),
    extracted: () => readdirSync(path.join(dir, 'tmp')),
  };
}

it('accepts a format 1 backup without an external checksum or attachments', () => {
  const f = fixture(hash);
  expect(f.run('backup.sh', '--verify').status).toBe(0);
  expect(f.calls()).toEqual(['unpack', 'list']);
  expect(f.extracted()).toEqual([]);
});

it('refuses a mismatched dump before any restore operation', () => {
  const f = fixture('0'.repeat(64));
  for (const result of [
    f.run('backup.sh', '--verify'),
    f.run('backup.sh', '--restore-test'),
    f.run('restore.sh', '--yes'),
  ]) {
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Контрольная сумма дампа');
  }
  expect(f.calls()).toEqual(['unpack', 'unpack', 'unpack']);
  expect(f.extracted()).toEqual([]);
});

it.each([
  [null, 1],
  [hash, 'unknown'],
] as const)('rejects invalid manifest metadata %#', (checksum, migrations) => {
  const f = fixture(checksum, migrations);
  expect(f.run('backup.sh', '--verify').status).toBe(1);
  expect(f.calls()).toEqual(['unpack']);
  expect(f.extracted()).toEqual([]);
});

it.each([0, 1])(
  'checks migration count %i against the temporary database and cleans up',
  (count) => {
    const f = fixture(hash, count);
    const result = f.run('backup.sh', '--restore-test');
    expect(result.status).toBe(count === 0 ? 0 : 1);
    expect(f.calls()).toEqual(['unpack', 'list', 'create', 'restore', 'drop']);
    expect(f.extracted()).toEqual([]);
  },
);

it('reads the backup once before requesting restore confirmation', () => {
  const f = fixture(hash);
  const result = f.run('restore.sh');
  expect(result.status).not.toBe(0); // No confirmation from stdin.
  expect(result.stderr).toContain('будет ЗАМЕНЕНА');
  expect(f.calls()).toEqual(['unpack', 'list']);
  expect(f.extracted()).toEqual([]);
});
