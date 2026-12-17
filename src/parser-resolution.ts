import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

type ParserName = 'typescript' | 'acorn';
type ParserEntry = { logicalPackage: string; packageRoot: string; metadata: string; metadataSha256: string; entry: string; entrySha256: string };
export type ParserSelection = Record<ParserName, ParserEntry>;
const spec = {
  typescript: { version: '5.9.3', entry: 'lib/typescript.js' },
  acorn: { version: '8.18.0', entry: 'dist/acorn.mjs' },
} as const;
const sameStat = (value: { dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number }) =>
  [value.dev, value.ino, value.size, value.mtimeMs, value.ctimeMs].join(':');

async function stableFile(file: string): Promise<{ path: string; sha256: string; bytes: Buffer }> {
  const actual = await realpath(file), before = await stat(actual);
  if (!before.isFile()) throw new Error('Parser input is not a regular file');
  const bytes = await readFile(actual), after = await stat(actual);
  if (sameStat(before) !== sameStat(after) || bytes.length !== after.size || await realpath(file) !== actual) throw new Error('Parser changed during capture');
  return { path: actual, sha256: createHash('sha256').update(bytes).digest('hex'), bytes };
}

function inside(root: string, file: string) {
  const relative = path.relative(root, file);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** Supports the explicit repo/node_modules parser layout used by the local fixture. */
export async function captureParserSelection(importerDir: string, resolved: Record<ParserName, string>): Promise<ParserSelection> {
  const nested = await lstat(path.join(importerDir, 'node_modules')).catch((error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? undefined : Promise.reject(error));
  if (nested) throw new Error('Nested parser package resolution is unsupported');
  const result = {} as ParserSelection;
  for (const name of ['typescript', 'acorn'] as const) {
    const logicalPackage = path.resolve(importerDir, '..', 'node_modules', name);
    const packageRoot = await realpath(logicalPackage);
    if (!(await stat(packageRoot)).isDirectory()) throw new Error('Parser package is not a directory');
    const metadata = await stableFile(path.join(logicalPackage, 'package.json'));
    const entry = await stableFile(path.join(logicalPackage, spec[name].entry));
    const info = JSON.parse(metadata.bytes.toString('utf8'));
    if (!inside(packageRoot, metadata.path) || !inside(packageRoot, entry.path) || info.version !== spec[name].version ||
        await realpath(resolved[name]) !== entry.path || await realpath(logicalPackage) !== packageRoot) {
      throw new Error('Unsupported parser package resolution');
    }
    result[name] = { logicalPackage, packageRoot, metadata: metadata.path, metadataSha256: metadata.sha256,
      entry: entry.path, entrySha256: entry.sha256 };
  }
  return result;
}

/** A fresh Bun process avoids the long-running resolver cache. No parser code is executed. */
function freshResolution(importer: string, cwd: string): Record<ParserName, string> {
  const code = `const from=Bun.argv[1]; process.stdout.write(JSON.stringify({typescript:Bun.resolveSync('typescript',from),acorn:Bun.resolveSync('acorn',from)}));`;
  const result = spawnSync(process.execPath, ['-e', code, '--', importer], { cwd, encoding: 'utf8', timeout: 5000, maxBuffer: 65536,
    env: { ...process.env, BIOMANCY_UPDATE_TOKEN: '' } });
  if (result.error || result.status !== 0) throw new Error('Unable to verify fresh parser resolution');
  const value: unknown = JSON.parse(result.stdout);
  if (!value || typeof value !== 'object' || typeof (value as Record<string, unknown>).typescript !== 'string' ||
      typeof (value as Record<string, unknown>).acorn !== 'string') throw new Error('Invalid fresh parser resolution');
  return value as Record<ParserName, string>;
}

const parserChanged = () => new Error('Parser package or resolution changed since capture; restart the environment');

/** Check fresh resolutions one at a time. The injected operations let the
 * caller bind the real resolver while allowing tests to avoid child processes.
 * The interruption assertion is deliberately outside the normalization catches:
 * a failed parser operation remains a parser failure, even if cancellation races.
 */
export async function assertFreshParserResolutionsCurrent(
  expected: ParserSelection,
  cwdPaths: readonly string[],
  resolveFresh: (cwd: string) => Record<ParserName, string>,
  resolvePath: (file: string) => Promise<string>,
  assertNotInterrupted: () => void,
): Promise<void> {
  assertNotInterrupted();
  for (const cwd of [...new Set(cwdPaths)]) {
    assertNotInterrupted();
    let fresh: Record<ParserName, string>;
    try { fresh = resolveFresh(cwd); } catch { throw parserChanged(); }
    assertNotInterrupted();
    let typescript: string;
    try { typescript = await resolvePath(fresh.typescript); } catch { throw parserChanged(); }
    if (typescript !== expected.typescript.entry) throw parserChanged();
    assertNotInterrupted();
    let acorn: string;
    try { acorn = await resolvePath(fresh.acorn); } catch { throw parserChanged(); }
    if (acorn !== expected.acorn.entry) throw parserChanged();
    assertNotInterrupted();
  }
  assertNotInterrupted();
}

/** Recheck logical selection, package metadata and fresh build-context resolution. */
export async function assertParserSelectionCurrent(expected: ParserSelection, importerDir: string, cwdPaths: readonly string[],
  assertNotInterrupted: () => void = () => {}) {
  assertNotInterrupted();
  try {
    const current = await captureParserSelection(importerDir, { typescript: expected.typescript.entry, acorn: expected.acorn.entry });
    if (JSON.stringify(current) !== JSON.stringify(expected)) throw new Error();
  } catch { throw parserChanged(); }
  assertNotInterrupted();
  const importer = path.join(importerDir, 'compiler.ts');
  await assertFreshParserResolutionsCurrent(expected, cwdPaths, (cwd) => freshResolution(importer, cwd), realpath, assertNotInterrupted);
  assertNotInterrupted();
}
