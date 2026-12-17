import { accessSync, constants, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { assertSupportedTsrs, compilerIdentity, SUPPORTED_TSRS_RELEASE } from './compiler.ts';

const PLATFORMS = {
  '@tsrs/darwin-arm64': { os: 'darwin', cpu: 'arm64' },
  '@tsrs/linux-arm64-gnu': { os: 'linux', cpu: 'arm64', libc: 'glibc' },
  '@tsrs/linux-arm64-musl': { os: 'linux', cpu: 'arm64', libc: 'musl' },
  '@tsrs/linux-x64-gnu': { os: 'linux', cpu: 'x64', libc: 'glibc' },
  '@tsrs/linux-x64-musl': { os: 'linux', cpu: 'x64', libc: 'musl' },
} as const;
type PlatformName = keyof typeof PLATFORMS;
const LIBRARY = /^lib(?:\..+)?\.d\.ts$/;
const hash = (value: Uint8Array) => createHash('sha256').update(value).digest('hex');
const fingerprint = (value: { dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number }) =>
  [value.dev, value.ino, value.size, value.mtimeMs, value.ctimeMs].join(':');

function manifest(file: string) {
  const link = lstatSync(file);
  if (!link.isFile() || link.isSymbolicLink()) throw new Error('Package metadata is not a regular file');
  const resolved = realpathSync(file);
  const before = statSync(resolved);
  if (!before.isFile() || resolved !== path.join(realpathSync(path.dirname(file)), 'package.json')) {
    throw new Error('Package metadata is not a regular file in its package directory');
  }
  const bytes = readFileSync(resolved);
  const after = statSync(resolved);
  if (fingerprint(before) !== fingerprint(after) || realpathSync(file) !== resolved) throw new Error('Package metadata changed while reading');
  const value: unknown = JSON.parse(bytes.toString('utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Package metadata is invalid');
  return { file: resolved, value: value as Record<string, any>, sha256: hash(bytes) };
}

// Bun can cache require.resolve across symlink retargets. Compare its result
// with the first existing logical package path on Node's resolution search list.
function packageSelection(requireFrom: NodeRequire, name: string) {
  const specifier = `${name}/package.json`;
  const directories = requireFrom.resolve.paths(specifier);
  if (!directories) throw new Error('Package resolution search paths are unavailable');
  let logical: string | undefined;
  for (const directory of directories) {
    const packageDir = path.join(directory, name);
    try { lstatSync(packageDir); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    logical = path.join(packageDir, 'package.json');
    break;
  }
  if (!logical) throw new Error(`Package is not installed: ${name}`);
  const resolved = realpathSync(requireFrom.resolve(specifier));
  if (realpathSync(logical) !== resolved) throw new Error(`Package resolution changed: ${name}`);
  return { logical, resolved };
}

/** Check an explicit native path before starting an environment; this does not establish provenance. */
export function inspectTsrsExecutable(value: string) {
  if (typeof value !== 'string' || !value || /[\r\n]/.test(value)) throw new Error('A valid tsrs executable path is required');
  const executable = path.resolve(value);
  const before = lstatSync(executable);
  if (!before.isFile() || before.isSymbolicLink() || realpathSync(executable) !== executable) {
    throw new Error('Native tsrs executable must be a regular canonical file without symlinks');
  }
  accessSync(executable, constants.X_OK);
  const compiler = compilerIdentity(executable);
  assertSupportedTsrs(compiler);
  const after = lstatSync(executable);
  if (!after.isFile() || after.isSymbolicLink() || fingerprint(before) !== fingerprint(after) || realpathSync(executable) !== executable) {
    throw new Error('Native tsrs executable changed during inspection');
  }
  return { path: executable, compiler };
}

/** Inspect the explicitly selected installed package. It does not install or modify anything. */
export function resolveInstalledTsrs(projectDir: string, platformPackage: string) {
  if (typeof projectDir !== 'string' || typeof platformPackage !== 'string' || !Object.hasOwn(PLATFORMS, platformPackage)) {
    throw new Error('Select a supported tsrs platform package explicitly');
  }
  const selected = platformPackage as PlatformName;
  const spec: { os: string; cpu: string; libc?: string } = PLATFORMS[selected];
  if (spec.os !== process.platform || spec.cpu !== process.arch) throw new Error('Selected tsrs package does not match this operating system and CPU');
  const root = realpathSync(projectDir);
  const projectRequire = createRequire(path.join(root, 'package.json'));
  const wrapperSelection = packageSelection(projectRequire, 'tsrs');
  if (wrapperSelection.logical !== path.join(root, 'node_modules', 'tsrs', 'package.json')) {
    throw new Error('The pinned tsrs wrapper must be installed in this project');
  }
  const wrapper = manifest(wrapperSelection.logical);
  if (wrapper.value.name !== 'tsrs' || wrapper.value.version !== SUPPORTED_TSRS_RELEASE ||
      wrapper.value.exports?.['./package.json'] !== './package.json' ||
      wrapper.value.optionalDependencies?.[selected] !== SUPPORTED_TSRS_RELEASE) {
    throw new Error('Installed tsrs wrapper metadata does not match the pinned release and selected package');
  }
  // Match the wrapper's module-resolution context without importing its private helper.
  const fromWrapper = createRequire(path.join(path.dirname(wrapper.file), 'lib', 'getExePath.js'));
  const nativeSelection = packageSelection(fromWrapper, selected);
  const native = manifest(nativeSelection.logical);
  const meta = native.value;
  if (meta.name !== selected || meta.version !== SUPPORTED_TSRS_RELEASE ||
      meta.exports?.['./package.json'] !== './package.json' ||
      !Array.isArray(meta.os) || !meta.os.includes(spec.os) || !Array.isArray(meta.cpu) || !meta.cpu.includes(spec.cpu) ||
      (spec.libc && (!Array.isArray(meta.libc) || !meta.libc.includes(spec.libc))) || !Array.isArray(meta.files)) {
    throw new Error('Installed tsrs platform metadata does not match the selected package');
  }
  const packageRoot = path.dirname(native.file);
  const executable = path.join(packageRoot, 'tsrs');
  const declaredLibraries = meta.files.filter((value: unknown) => typeof value === 'string' && LIBRARY.test(value)).sort();
  const actualLibraries = readdirSync(packageRoot).filter((name) => LIBRARY.test(name)).sort();
  if (!meta.files.includes('tsrs') || !declaredLibraries.length ||
      JSON.stringify(declaredLibraries) !== JSON.stringify(actualLibraries)) {
    throw new Error('Native tsrs libraries differ from the platform package metadata');
  }
  const { compiler } = inspectTsrsExecutable(executable);
  const wrapperAfter = packageSelection(projectRequire, 'tsrs');
  const nativeAfter = packageSelection(fromWrapper, selected);
  if (wrapperAfter.logical !== wrapperSelection.logical || wrapperAfter.resolved !== wrapperSelection.resolved ||
      nativeAfter.logical !== nativeSelection.logical || nativeAfter.resolved !== nativeSelection.resolved ||
      manifest(wrapperAfter.logical).sha256 !== wrapper.sha256 || manifest(nativeAfter.logical).sha256 !== native.sha256) {
    throw new Error('Package selection changed during inspection');
  }
  return { path: executable, release: SUPPORTED_TSRS_RELEASE, platformPackage: selected,
    wrapperMetadataSha256: wrapper.sha256, platformMetadataSha256: native.sha256, compiler };
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    if (!['--package', '--executable'].includes(args[0]) || !args[1] || args.length > 3 ||
        (args.length === 3 && args[2] !== '--path-only')) {
      throw new Error('Usage: bun run src/tsrs-package.ts (--package @tsrs/<platform> | --executable PATH) [--path-only]');
    }
    const result = args[0] === '--package' ? resolveInstalledTsrs(process.cwd(), args[1]) : inspectTsrsExecutable(args[1]);
    process.stdout.write(args[2] === '--path-only' ? `${result.path}\n` : `${JSON.stringify(result, null, 2)}\n`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
