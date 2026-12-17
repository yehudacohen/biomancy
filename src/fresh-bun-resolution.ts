import { createHash } from 'node:crypto';
import { constants, closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

export interface FilePin {
  /** Project-relative spelling; each sampled canonical path must be inside projectDir. */
  readonly path: string;
  readonly sha256: string;
}
export interface FreshBunResolutionRequest {
  /** Trusted synthetic project and a trusted caller-selected Bun binary. */
  readonly projectDir: string;
  readonly bunPath: string;
  readonly bunSha256: string;
  readonly specifier: string;
  readonly importer: FilePin;
  readonly packageJson: FilePin;
  readonly runtimeFile: FilePin;
}
interface FreshBunResolutionWitness {
  readonly format: 'biomancy.fresh-bun-resolution/v1';
  readonly projectDir: string;
  readonly bunSha256: string;
  readonly bunVersion: string;
  readonly childSourceSha256: string;
  readonly resolverFlags: readonly string[];
  readonly environmentPolicy: 'fixed-minimal/v1';
  readonly specifier: string;
  readonly importer: FilePin;
  readonly packageJson: FilePin;
  readonly runtimeFile: FilePin;
  readonly observations: 2;
  readonly digest: string;
}

type Fingerprinted = { path: string; sha256: string; fingerprint: string; content?: Buffer };
const FORMAT = 'biomancy.fresh-bun-resolution/v1' as const;
const VERSION = typeof Bun !== 'undefined' ? Bun.version : (process.versions.bun ?? '1.3.14');
const FLAGS = ['--no-install', '--no-env-file', '--config=/dev/null'] as const;
const CHILD = `try {
  const expected = { PATH: '/usr/bin:/bin', TMPDIR: '/tmp', LANG: 'C', TZ: 'UTC' };
  if (Object.keys(process.env).sort().join(',') !== 'LANG,PATH,TMPDIR,TZ' ||
      Object.entries(expected).some(([name, value]) => process.env[name] !== value)) process.exit(38);
  const resolved = Bun.resolveSync(process.argv[1], process.argv[2]);
  process.stdout.write(JSON.stringify({ resolved, version: Bun.version, executable: process.execPath }));
} catch { process.exit(37); }`;
const hash = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
const inside = (root: string, candidate: string) => candidate === root || candidate.startsWith(root + path.sep);
const ident = (s: ReturnType<typeof lstatSync>) => [s.dev, s.ino, s.mode, s.size, s.mtimeMs, s.ctimeMs].join(':');
const validHash = (value: string) => /^[0-9a-f]{64}$/.test(value);
function fail(message: string): never { throw new Error(message); }
function relativeName(name: string): void {
  if (!name || name.length > 1024 || !/^[A-Za-z0-9@._/-]+$/.test(name) || name.startsWith('/') ||
      name.split('/').some((part) => !part || part === '.' || part === '..')) fail('Unsupported project-relative path');
}
function readStable(file: string, maxBytes: number, keepContent = false): Fingerprinted {
  const before = lstatSync(file);
  if (!before.isFile() || before.isSymbolicLink() || before.size > maxBytes) fail('Unsupported pinned file');
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || ident(before) !== ident(opened)) fail('Pinned file changed on open');
    const h = createHash('sha256'), block = Buffer.allocUnsafe(65536), parts: Buffer[] = [];
    let total = 0;
    while (true) {
      const limit = Math.min(block.length, opened.size + 1 - total);
      const count = readSync(fd, block, 0, limit, null);
      if (!count) break;
      total += count;
      if (total > opened.size || total > maxBytes) fail('Pinned file grew during read');
      h.update(block.subarray(0, count));
      if (keepContent) parts.push(Buffer.from(block.subarray(0, count)));
    }
    const after = fstatSync(fd), named = lstatSync(file);
    if (ident(opened) !== ident(after) || ident(after) !== ident(named) || total !== opened.size) {
      fail('Pinned file changed during read');
    }
    return { path: file, sha256: h.digest('hex'), fingerprint: ident(after),
      ...(keepContent ? { content: Buffer.concat(parts) } : {}) };
  } finally { closeSync(fd); }
}
function sameFile(a: Fingerprinted, b: Fingerprinted): boolean {
  return a.path === b.path && a.sha256 === b.sha256 && a.fingerprint === b.fingerprint;
}

/**
 * Observe one scoped bare import twice in separate neutral-config Bun 1.3.14
 * processes. This is a sampled resolution check, not an atomic snapshot or a
 * tsrs/Vite/actor witness. The caller must separately pin and revalidate all
 * configuration and ancestor namespaces used by the real consumer.
 */
export function verifyFreshBunResolution(request: FreshBunResolutionRequest): FreshBunResolutionWitness {
  if (!request || typeof request.projectDir !== 'string' || typeof request.bunPath !== 'string' ||
      typeof request.bunSha256 !== 'string' || !validHash(request.bunSha256) ||
      typeof request.specifier !== 'string' || request.specifier.length > 214 || !/^@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/.test(request.specifier)) {
    fail('Invalid fresh resolver request');
  }
  for (const pin of [request.importer, request.packageJson, request.runtimeFile]) {
    if (!pin || typeof pin.path !== 'string' || typeof pin.sha256 !== 'string' || !validHash(pin.sha256)) fail('Invalid file pin');
    relativeName(pin.path);
  }
  if (!path.isAbsolute(request.projectDir) || !path.isAbsolute(request.bunPath)) fail('Absolute project and runtime paths are required');
  const root = realpathSync(request.projectDir), binary = realpathSync(request.bunPath);
  const rootStat = statSync(root);
  if (!rootStat.isDirectory()) fail('Project root must be a directory');
  const rootIdentity = [rootStat.dev, rootStat.ino, rootStat.mode].join(':');
  const sample = (pin: FilePin, content = false): Fingerprinted => {
    const candidate = path.join(root, ...pin.path.split('/'));
    const canonical = realpathSync(candidate);
    if (!inside(root, canonical) || canonical === root) fail('Pinned file escapes project');
    const observed = readStable(canonical, 2 * 1024 * 1024, content);
    if (observed.sha256 !== pin.sha256 || realpathSync(candidate) !== canonical) fail('Pinned file differs');
    return observed;
  };
  const importer = sample(request.importer), metadata = sample(request.packageJson, true), runtime = sample(request.runtimeFile);
  if (importer.path !== path.join(root, ...request.importer.path.split('/'))) fail('Importer path must be canonical');
  if (path.basename(metadata.path) !== 'package.json' || !runtime.path.endsWith('.js') ||
      !inside(path.dirname(metadata.path), runtime.path)) fail('Unsupported selected package paths');
  let manifest: any;
  const metadataText = metadata.content!.toString('utf8');
  if (!Buffer.from(metadataText, 'utf8').equals(metadata.content!)) fail('Package metadata must be UTF-8');
  try { manifest = JSON.parse(metadataText); }
  catch { return fail('Package metadata must be JSON'); }
  const entry = manifest?.exports?.['.'];
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) || manifest.name !== request.specifier ||
      manifest.type !== 'module' || !entry || typeof entry !== 'object' || Array.isArray(entry) ||
      Object.keys(entry).length !== 2 || typeof entry.import !== 'string' || typeof entry.types !== 'string' ||
      !entry.import.startsWith('./dist/') || !entry.import.endsWith('.js') || entry.types !== entry.import.slice(0, -3) + '.d.ts') {
    fail('Unsupported selected package metadata');
  }
  relativeName(entry.import.slice(2));
  if (entry.import.slice(2).split('/').some((part: string) => part.startsWith('.') || part.toLowerCase() === 'node_modules')) {
    fail('Unsupported selected package target');
  }
  const exportTarget = realpathSync(path.resolve(path.dirname(metadata.path), entry.import));
  if (!inside(path.dirname(metadata.path), exportTarget) || exportTarget !== runtime.path) fail('Package export target differs');
  const bunBefore = readStable(binary, 256 * 1024 * 1024);
  if (bunBefore.sha256 !== request.bunSha256) fail('Bun binary differs');
  const observe = (): void => {
    const result = spawnSync(binary, [...FLAGS, '--eval', CHILD, '--', request.specifier, importer.path], {
      cwd: root, encoding: 'utf8', timeout: 5000, maxBuffer: 64 * 1024,
      env: { PATH: '/usr/bin:/bin', TMPDIR: '/tmp', LANG: 'C', TZ: 'UTC' },
    });
    if (result.error || result.status !== 0 || result.signal) fail('Fresh resolver failed');
    let output: any;
    try { output = JSON.parse(result.stdout); } catch { return fail('Fresh resolver output differs'); }
    if (!output || output.version !== VERSION || typeof output.resolved !== 'string' || !path.isAbsolute(output.resolved) ||
        typeof output.executable !== 'string' || realpathSync(output.executable) !== binary) fail('Fresh resolver identity differs');
    const resolved = realpathSync(output.resolved);
    if (!inside(root, resolved) || resolved !== runtime.path) fail('Resolved runtime file differs');
  };
  observe();
  observe();
  const importerAfter = sample(request.importer), metadataAfter = sample(request.packageJson), runtimeAfter = sample(request.runtimeFile);
  const bunAfter = readStable(binary, 256 * 1024 * 1024);
  const rootAfter = statSync(root);
  if (!sameFile(importer, importerAfter) || !sameFile(metadata, metadataAfter) || !sameFile(runtime, runtimeAfter) ||
      !sameFile(bunBefore, bunAfter) || realpathSync(request.projectDir) !== root ||
      [rootAfter.dev, rootAfter.ino, rootAfter.mode].join(':') !== rootIdentity) fail('Resolution inputs changed');
  const canonicalPin = (file: Fingerprinted): FilePin => ({ path: path.relative(root, file.path).split(path.sep).join('/'), sha256: file.sha256 });
  const material = { format: FORMAT, projectDir: root, bunSha256: bunBefore.sha256, bunVersion: VERSION,
    childSourceSha256: hash(CHILD), resolverFlags: [...FLAGS], environmentPolicy: 'fixed-minimal/v1' as const,
    specifier: request.specifier, importer: canonicalPin(importer),
    packageJson: canonicalPin(metadata), runtimeFile: canonicalPin(runtime), observations: 2 as const };
  return { ...material, digest: `sha256:${hash(JSON.stringify(material))}` };
}
