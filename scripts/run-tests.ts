// Runs the full Bun test suite with canonical TMPDIR (preventing macOS /var -> /private/var
// realpath mismatches), auto-resolved BIOMANCY_TSRS from the installed @tsrs platform package,
// and isolated execution of opt-in tests so zero tests are skipped.
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const ISOLATED_OPT_IN_TESTS = new Set([
  'custody-read-diagnostics.test.ts',
  'relative-competitor-race.test.ts',
]);

function detectTsrsExecutable(repoRoot: string): string | undefined {
  if (process.env.BIOMANCY_TSRS) return process.env.BIOMANCY_TSRS;
  const candidates =
    process.platform === 'darwin'
      ? [`@tsrs/darwin-${process.arch}`]
      : process.platform === 'linux'
        ? [`@tsrs/linux-${process.arch}-gnu`, `@tsrs/linux-${process.arch}-musl`]
        : [];
  for (const pkg of candidates) {
    const bin = path.join(repoRoot, 'node_modules', pkg, 'tsrs');
    if (existsSync(bin)) return realpathSync(bin);
  }
  return undefined;
}

const repoRoot = realpathSync(path.resolve(import.meta.dir, '..'));
const env: Record<string, string | undefined> = {
  ...process.env,
  TMPDIR: realpathSync(tmpdir()),
};
const tsrs = detectTsrsExecutable(repoRoot);
if (tsrs) env.BIOMANCY_TSRS = tsrs;

const userArgs = process.argv.slice(2);
if (userArgs.length > 0) {
  const proc = Bun.spawnSync([process.execPath, 'test', ...userArgs], {
    cwd: repoRoot,
    env,
    stdin: 'inherit',
    stdout: 'inherit',
    stderr: 'inherit',
  });
  process.exit(proc.exitCode ?? 1);
}

const standardTests = readdirSync(path.join(repoRoot, 'test'))
  .filter((name) => name.endsWith('.test.ts') && !ISOLATED_OPT_IN_TESTS.has(name))
  .sort()
  .map((name) => path.join('test', name));

const mainRun = Bun.spawnSync([process.execPath, 'test', ...standardTests], {
  cwd: repoRoot,
  env,
  stdin: 'inherit',
  stdout: 'inherit',
  stderr: 'inherit',
});
if (mainRun.exitCode !== 0) process.exit(mainRun.exitCode ?? 1);

const optInRun = Bun.spawnSync([process.execPath, 'run', 'scripts/opt-in-tests.ts'], {
  cwd: repoRoot,
  env,
  stdin: 'inherit',
  stdout: 'inherit',
  stderr: 'inherit',
});
process.exit(optInRun.exitCode ?? 1);
