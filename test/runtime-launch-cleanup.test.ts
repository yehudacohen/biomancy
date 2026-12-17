import { test } from 'bun:test';
import { fileURLToPath } from 'node:url';

// The fake filesystem is confined to this dedicated child process.
const mode = process.env.BIOMANCY_RUNTIME_CLEANUP_TEST_MODE;
const parent = process.env.BIOMANCY_RUNTIME_CLEANUP_TEST_PARENT_PID;
if (mode !== undefined || parent !== undefined) {
  if (mode !== 'cases' || !parent || !/^[1-9][0-9]*$/.test(parent) || Number(parent) !== process.ppid) {
    throw new Error('Invalid isolated runtime-cleanup test child');
  }
  await import('./runtime-launch-cleanup-cases.ts');
} else {
  const names = [
    'successful setup retains the returned launch link',
    'a captured private link is retired after a pre-launch validation failure',
    'an empty private directory is retired if link creation failed',
    'an initially unowned directory is retained before link creation',
    'unverified setup retains entries: unknown-link',
    'unverified setup retains entries: changed-link',
    'unverified setup retains entries: changed-target',
    'unverified setup retains entries: vanished-link',
    'unverified setup retains entries: extra-entry',
    'unverified setup retains entries: changed-directory',
    'unverified setup retains entries: changed-directory-owner',
    'unverified setup retains entries: changed-link-owner',
    'unverified setup retains entries: changed-directory-group',
    'unverified setup retains entries: changed-link-group',
    'unlink failure retains the first cause and private cleanup error',
    'rmdir failure retains the first cause and private cleanup error',
    'a new entry after unlink prevents directory removal',
  ];
  test('runtime launch cleanup fakes stay in one owned child', () => {
    let child: ReturnType<typeof Bun.spawnSync>;
    try {
      child = Bun.spawnSync({ cmd: [process.execPath, '--no-env-file', '--no-install', 'test', fileURLToPath(import.meta.url)],
        env: { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C', CI: '1', NO_COLOR: '1',
          BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0', BUN_TELEMETRY_DISABLED: '1',
          BIOMANCY_RUNTIME_CLEANUP_TEST_MODE: 'cases', BIOMANCY_RUNTIME_CLEANUP_TEST_PARENT_PID: String(process.pid) },
        stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', detached: false, timeout: 10_000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 });
    } catch (cause) { throw new Error('Synthetic child birth or settlement is unknown', { cause }); }
    if (!Number.isSafeInteger(child.pid) || child.pid <= 1 || child.success !== true || child.exitCode !== 0 ||
        child.signalCode != null || child.exitedDueToTimeout === true || child.exitedDueToMaxBuffer === true ||
        !Buffer.isBuffer(child.stdout) || !Buffer.isBuffer(child.stderr) ||
        child.stdout.length >= 64 * 1024 || child.stderr.length >= 64 * 1024) {
      throw new Error('Synthetic cleanup child did not return a settled bounded result');
    }
    const stdout = child.stdout.toString('utf8'), stderr = child.stderr.toString('utf8'), lines = stderr.split(/\r?\n/);
    if (!/^bun test v/m.test(stdout) || !/^\s*17 pass\s*$/m.test(stderr) || !/^\s*0 fail\s*$/m.test(stderr) ||
        names.some((name) => lines.filter((line) => line === `(pass) ${name}` || line.startsWith(`(pass) ${name} `)).length !== 1)) {
      throw new Error('Synthetic cleanup child did not report all named cases');
    }
    console.log(`runtime-cleanup: seventeen isolated fake cases passed; pid=${child.pid}`);
  }, 15_000);
}
