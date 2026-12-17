import { test } from 'bun:test';
import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

// The cases mock node:fs/promises. Load them only in a dedicated child.
const mode = process.env.BIOMANCY_CUSTODY_READ_TEST_MODE;
const parent = process.env.BIOMANCY_CUSTODY_READ_TEST_PARENT_PID;
const root = process.env.BIOMANCY_CUSTODY_READ_TEST_ROOT;
function requireFixtureRoot(value: string | undefined): asserts value is string {
  if (!value || !isAbsolute(value) || typeof process.getuid !== 'function') throw new Error('A private synthetic fixture root is required');
  const info = lstatSync(value);
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid() ||
      (info.mode & 0o077) !== 0 || realpathSync(value) !== value) throw new Error('Synthetic fixture root is unavailable');
}
if (mode !== undefined || parent !== undefined) {
  if (mode !== 'cases' || !parent || !/^[1-9][0-9]*$/.test(parent) || Number(parent) !== process.ppid) {
    throw new Error('Invalid isolated custody-read test child');
  }
  requireFixtureRoot(root);
  if (process.env.TMPDIR !== root || process.env.BIOMANCY_NONWATCH_TEST_ROOT !== root) {
    throw new Error('Synthetic temporary root differs');
  }
  await import('./custody-read-diagnostics-cases.ts');
} else {
  const names = [
    'post-read predicate and later close cause remain private and distinct',
    'filesystem error remains a private cause without exporting its message',
    'canonical-path mismatch records only private comparison booleans',
    'asynchronous custody observation forwards its failure before stopping',
    'fresh synthetic registrations retain canonical-path identity',
  ];
  const runCases = () => {
    requireFixtureRoot(root);
    let child: ReturnType<typeof Bun.spawnSync>;
    try {
      child = Bun.spawnSync({ cmd: [process.execPath, '--no-env-file', '--no-install', 'test', fileURLToPath(import.meta.url)],
        env: { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C', CI: '1', NO_COLOR: '1', TMPDIR: root,
          BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0', BUN_TELEMETRY_DISABLED: '1',
          BIOMANCY_CUSTODY_READ_TEST_MODE: 'cases', BIOMANCY_CUSTODY_READ_TEST_PARENT_PID: String(process.pid),
          BIOMANCY_CUSTODY_READ_TEST_ROOT: root, BIOMANCY_NONWATCH_TEST_ROOT: root },
        stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', detached: false,
        timeout: 15_000, killSignal: 'SIGKILL', maxBuffer: 128 * 1024 });
    } catch (cause) { throw new Error('Synthetic child birth or settlement is unknown', { cause }); }
    if (Buffer.isBuffer(child.stdout) && child.stdout.length < 128 * 1024) {
      for (const line of child.stdout.toString('utf8').split(/\r?\n/)) {
        if (!line.startsWith('{"kind":"synthetic-custody-diagnostic",')) continue;
        const value = JSON.parse(line), roles = ['actor-lock', 'actor-marker', 'launch-record', 'command-request', 'other'];
        const checks = ['before-type', 'before-symlink', 'before-size', 'opened-type', 'opened-device', 'opened-inode',
          'opened-size', 'read-eof', 'read-extra', 'buffer-size', 'after-device', 'after-inode', 'after-size', 'after-mtime',
          'current-type', 'current-symlink', 'current-device', 'current-inode', 'current-size', 'current-mtime', 'current-realpath',
          'io-before-lstat', 'io-open', 'io-opened-stat', 'buffer-allocation', 'io-read', 'io-extra-read', 'io-after-stat',
          'io-current-lstat', 'io-realpath', 'io-close', 'other'];
        if (value.category === 'other') { console.log('{"kind":"synthetic-custody-diagnostic","category":"other"}'); continue; }
        if (!roles.includes(value.role) || !checks.includes(value.check)) throw new Error('Synthetic diagnostic differs');
        const relation = value.relation;
        if (relation && ['sameParent', 'sameBasename', 'sameLength', 'sameIgnoringCase', 'sameUnicodeNormalized', 'absolute']
          .some((key) => typeof relation[key] !== 'boolean')) throw new Error('Synthetic diagnostic differs');
        console.log(JSON.stringify({ kind: 'synthetic-custody-diagnostic', role: value.role, check: value.check,
          ...(relation ? { relation: { sameParent: relation.sameParent, sameBasename: relation.sameBasename,
            sameLength: relation.sameLength, sameIgnoringCase: relation.sameIgnoringCase,
            sameUnicodeNormalized: relation.sameUnicodeNormalized, absolute: relation.absolute } } : {}) }));
      }
    }
    if (!Number.isSafeInteger(child.pid) || child.pid <= 1 || child.success !== true || child.exitCode !== 0 ||
        child.signalCode != null || child.exitedDueToTimeout === true || child.exitedDueToMaxBuffer === true ||
        !Buffer.isBuffer(child.stdout) || !Buffer.isBuffer(child.stderr) ||
        child.stdout.length >= 128 * 1024 || child.stderr.length >= 128 * 1024) {
      throw new Error('Synthetic custody-read child did not return a settled bounded result');
    }
    const stdout = child.stdout.toString('utf8'), stderr = child.stderr.toString('utf8'), lines = stderr.split(/\r?\n/);
    if (!/^bun test v/m.test(stdout) || !/^\s*5 pass\s*$/m.test(stderr) || !/^\s*0 fail\s*$/m.test(stderr) ||
        !/^\s*82 expect\(\) calls\s*$/m.test(stderr) ||
        names.some((name) => lines.filter((line) => line === `(pass) ${name}` || line.startsWith(`(pass) ${name} `)).length !== 1)) {
      throw new Error('Synthetic custody-read child did not report all named cases');
    }
    console.log(`custody-read: five isolated fake cases passed; pid=${child.pid}`);
  };
  if (root === undefined) test.skip('custody-read fakes stay in one owned child', runCases, 30_000);
  else test('custody-read fakes stay in one owned child', runCases, 30_000);
}
