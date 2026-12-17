// Runs the two tests that `bun test` skips by default, each alone and with the
// isolation it needs: the custody-read cases in a private fixture root, and the
// relative-competitor race that instruments the FileHandle prototype.
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'biomancy-opt-in-')));
const runs: ReadonlyArray<readonly [string, Record<string, string>]> = [
  ['test/custody-read-diagnostics.test.ts', { BIOMANCY_CUSTODY_READ_TEST_ROOT: root }],
  ['test/relative-competitor-race.test.ts', { BIOMANCY_RELATIVE_COMPETITOR_RACE_TEST: '1' }],
];
let failed = false;
try {
  for (const [file, env] of runs) {
    const child = Bun.spawnSync([process.execPath, 'test', file], { env: { ...process.env, ...env }, stdout: 'inherit', stderr: 'inherit' });
    if (child.exitCode !== 0) failed = true;
  }
} finally { rmSync(root, { recursive: true, force: true }); }
process.exit(failed ? 1 : 0);
