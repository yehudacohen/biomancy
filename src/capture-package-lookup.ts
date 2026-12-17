import { createHash } from 'node:crypto';
import { constants, closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { packageLookupCandidates, planPackageLookupInputs,
  type PackageLookupInputs, type PackageLookupObservation } from './package-lookup-inputs.ts';

export interface CapturePackageLookupOptions {
  /** Trusted, synthetic, secret-free project; this is not a confinement boundary. */
  readonly projectDir: string;
  readonly importer: string;
  readonly specifier: string;
}
interface CaptureHooks { afterFirstScan?: () => void }
interface LookupPathSample {
  readonly candidate: string;
  readonly prefix: string;
  readonly state: 'absent' | 'directory' | 'metadata-parent' | 'metadata';
  readonly fingerprint?: string;
  readonly canonical?: string;
  readonly targetFingerprint?: string;
}
interface CapturedPackageLookup {
  readonly format: 'biomancy.captured-package-lookup/v1';
  readonly projectDir: string;
  readonly rootFingerprint: string;
  readonly plan: PackageLookupInputs;
  readonly pathSamples: readonly LookupPathSample[];
  readonly observations: 2;
  readonly digest: string;
}
const FORMAT = 'biomancy.captured-package-lookup/v1' as const;
const MAX_STEPS = 512;
const MAX_METADATA_BYTES = 2 * 1024 * 1024;
const inside = (root: string, value: string) => value === root || value.startsWith(root + path.sep);
const ident = (s: ReturnType<typeof lstatSync>) => [s.dev, s.ino, s.mode, s.size, s.mtimeMs, s.ctimeMs].join(':');
function fail(message: string): never { throw new Error(message); }
function relative(root: string, value: string): string {
  if (!inside(root, value) || value === root) fail('Lookup path escapes project');
  return path.relative(root, value).split(path.sep).join('/');
}
function hashStable(file: string, maxBytes: number): { sha256: string; fingerprint: string } {
  const before = lstatSync(file);
  if (!before.isFile() || before.isSymbolicLink() || before.size > maxBytes) fail('Unsupported package metadata file');
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || ident(before) !== ident(opened)) fail('Package metadata changed on open');
    const h = createHash('sha256'), block = Buffer.allocUnsafe(65536);
    let total = 0;
    while (true) {
      const count = readSync(fd, block, 0, Math.min(block.length, opened.size + 1 - total), null);
      if (!count) break;
      total += count;
      if (total > opened.size || total > maxBytes) fail('Package metadata grew during read');
      h.update(block.subarray(0, count));
    }
    const after = fstatSync(fd), named = lstatSync(file);
    if (ident(opened) !== ident(after) || ident(after) !== ident(named) || total !== opened.size) {
      fail('Package metadata changed during read');
    }
    return { sha256: h.digest('hex'), fingerprint: ident(after) };
  } finally { closeSync(fd); }
}

/**
 * Sample caller-selected project-relative ancestor candidates twice. This is a
 * trusted-local observation, not an atomic snapshot, resolver proof, complete
 * build key or security boundary. No application or package code is run.
 */
export function capturePackageLookup(options: CapturePackageLookupOptions, hooks?: CaptureHooks): CapturedPackageLookup {
  if (!options) fail('Invalid package lookup capture request');
  const projectDir = options.projectDir, importer = options.importer, specifier = options.specifier;
  if (typeof projectDir !== 'string' || !path.isAbsolute(projectDir) ||
      typeof importer !== 'string' || typeof specifier !== 'string') fail('Invalid package lookup capture request');
  const candidates = packageLookupCandidates(importer, specifier);
  const root = realpathSync(projectDir), rootStat = lstatSync(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) fail('Project root must be a directory');
  const rootIdentity = ident(rootStat);
  const scan = () => {
    const observations: PackageLookupObservation[] = [], samples: LookupPathSample[] = [];
    let steps = 0;
    for (const candidate of candidates) {
      let current = root, absent = false;
      const parts = candidate.split('/');
      for (let index = 0; index < parts.length; index++) {
        if (++steps > MAX_STEPS) fail('Package lookup observation exceeds limits');
        const prefix = parts.slice(0, index + 1).join('/'), named = path.join(current, parts[index]);
        let stat: ReturnType<typeof lstatSync>;
        try { stat = lstatSync(named); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          samples.push({ candidate, prefix, state: 'absent' }); absent = true; break;
        }
        const canonical = realpathSync(named);
        if (!inside(root, canonical) || canonical === root) fail('Lookup path escapes project');
        const target = lstatSync(canonical);
        if (!target.isDirectory() || target.isSymbolicLink()) fail('Unsupported package lookup directory');
        samples.push({ candidate, prefix, state: 'directory', fingerprint: ident(stat),
          canonical: relative(root, canonical), targetFingerprint: ident(target) });
        current = canonical;
      }
      if (absent) { observations.push({ candidate, state: 'absent' }); continue; }
      const packageDir = current, namedMetadata = path.join(packageDir, 'package.json');
      let namedStat: ReturnType<typeof lstatSync>;
      try { namedStat = lstatSync(namedMetadata); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fail('Package metadata is missing');
        throw error;
      }
      const canonicalMetadata = realpathSync(namedMetadata);
      const canonicalName = relative(root, canonicalMetadata);
      const parentParts = canonicalName.split('/').slice(0, -1);
      for (let index = 0; index < parentParts.length; index++) {
        if (++steps > MAX_STEPS) fail('Package lookup observation exceeds limits');
        const prefix = parentParts.slice(0, index + 1).join('/');
        const directory = path.join(root, ...parentParts.slice(0, index + 1));
        const parentStat = lstatSync(directory), parentCanonical = realpathSync(directory);
        if (!parentStat.isDirectory() || parentStat.isSymbolicLink() || parentCanonical !== directory) {
          fail('Unsupported metadata parent directory');
        }
        samples.push({ candidate, prefix, state: 'metadata-parent', fingerprint: ident(parentStat), canonical: prefix });
      }
      const metadata = hashStable(canonicalMetadata, MAX_METADATA_BYTES);
      if (ident(namedStat) !== ident(lstatSync(namedMetadata)) || realpathSync(namedMetadata) !== canonicalMetadata) {
        fail('Package metadata path changed');
      }
      samples.push({ candidate, prefix: candidate + '/package.json', state: 'metadata',
        fingerprint: ident(namedStat), canonical: canonicalName, targetFingerprint: metadata.fingerprint });
      observations.push({ candidate, state: 'present', canonicalPackageDir: relative(root, packageDir),
        canonicalMetadataFile: canonicalName, metadataSha256: metadata.sha256 });
    }
    return { observations, samples, rootIdentity: ident(lstatSync(root)) };
  };
  const first = scan();
  hooks?.afterFirstScan?.();
  const second = scan();
  if (first.rootIdentity !== rootIdentity || second.rootIdentity !== rootIdentity || JSON.stringify(first) !== JSON.stringify(second) ||
      realpathSync(projectDir) !== root) fail('Package lookup changed during observation');
  const plan = planPackageLookupInputs(importer, specifier, first.observations);
  const pathSamples = Object.freeze(first.samples.map((sample) => Object.freeze(sample)));
  const material = { format: FORMAT, projectDir: root, rootFingerprint: rootIdentity, plan, pathSamples, observations: 2 as const };
  return Object.freeze({ ...material, digest: `sha256:${createHash('sha256').update(JSON.stringify(material)).digest('hex')}` });
}
