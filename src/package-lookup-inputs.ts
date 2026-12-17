import { createHash } from 'node:crypto';
import path from 'node:path';

export type PackageLookupObservation =
  | { readonly candidate: string; readonly state: 'absent' }
  | { readonly candidate: string; readonly state: 'present'; readonly canonicalPackageDir: string;
      readonly canonicalMetadataFile: string; readonly metadataSha256: string };
export interface PackageLookupInputs {
  readonly format: 'biomancy.package-lookup-inputs/v1';
  readonly scope: 'project-relative-ancestors-only';
  readonly importer: string;
  readonly specifier: string;
  readonly observations: readonly PackageLookupObservation[];
  readonly digest: string;
}
const FORMAT = 'biomancy.package-lookup-inputs/v1' as const;
const SCOPE = 'project-relative-ancestors-only' as const;
function fail(message: string): never { throw new Error(message); }
function validPath(name: string): boolean {
  return !!name && name.length <= 1024 && /^[A-Za-z0-9@._/-]+$/.test(name) && !name.startsWith('/') &&
    name.split('/').every((part) => !!part && part !== '.' && part !== '..');
}
function validSpecifier(name: string): boolean {
  return name.length <= 214 && /^@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/.test(name);
}

/** Conservative project-relative ancestor candidates; this reads no filesystem. */
export function packageLookupCandidates(importer: string, specifier: string): readonly string[] {
  if (typeof importer !== 'string' || !validPath(importer) || typeof specifier !== 'string' || !validSpecifier(specifier)) {
    fail('Unsupported package lookup input');
  }
  const result: string[] = [];
  for (let directory = path.posix.dirname(importer); ; directory = path.posix.dirname(directory)) {
    const prefix = directory === '.' ? '' : directory + '/';
    const candidate = `${prefix}node_modules/${specifier}`;
    if (!validPath(candidate) || result.length >= 64) fail('Package lookup exceeds limits');
    result.push(candidate);
    if (directory === '.') break;
  }
  return Object.freeze(result);
}

/**
 * Digest a caller-supplied observation for every project-relative ancestor
 * candidate. This does not inspect paths, establish absences or prove which
 * package a runtime selected. External resolution/configuration evidence and
 * a complete capture/invalidation contract remain required before build use.
 */
export function planPackageLookupInputs(importer: string, specifier: string,
  observations: readonly PackageLookupObservation[]): PackageLookupInputs {
  const candidates = packageLookupCandidates(importer, specifier);
  if (!Array.isArray(observations) || observations.length !== candidates.length) fail('Incomplete package lookup observations');
  const byPath = new Map<string, PackageLookupObservation>();
  for (let index = 0; index < candidates.length; index++) {
    const observation = observations[index];
    if (!observation || typeof observation !== 'object' || Array.isArray(observation)) fail('Invalid package lookup observation');
    // Read each caller-supplied property once. A getter must not be able to
    // change the value between validation, indexing and the frozen result.
    const ownKeys = Reflect.ownKeys(observation);
    if (ownKeys.some((key) => typeof key !== 'string')) fail('Invalid package lookup observation');
    const keys = (ownKeys as string[]).sort();
    const exactKeys = (expected: readonly string[]) => keys.length === expected.length && keys.every((key, i) => key === expected[i]);
    const candidate = observation.candidate;
    const state = observation.state;
    if (typeof candidate !== 'string' || !validPath(candidate) || byPath.has(candidate)) fail('Invalid package lookup observation');
    if (state === 'absent') {
      if (!exactKeys(['candidate', 'state'])) fail('Invalid absent package observation');
      byPath.set(candidate, { candidate, state: 'absent' });
    } else if (state === 'present') {
      const canonicalPackageDir = observation.canonicalPackageDir;
      const canonicalMetadataFile = observation.canonicalMetadataFile;
      const metadataSha256 = observation.metadataSha256;
      if (!exactKeys(['candidate', 'canonicalMetadataFile', 'canonicalPackageDir', 'metadataSha256', 'state']) ||
          typeof canonicalPackageDir !== 'string' || !validPath(canonicalPackageDir) ||
          typeof canonicalMetadataFile !== 'string' || !validPath(canonicalMetadataFile) ||
          typeof metadataSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(metadataSha256)) {
        fail('Invalid present package observation');
      }
      byPath.set(candidate, { candidate, state: 'present', canonicalPackageDir, canonicalMetadataFile, metadataSha256 });
    } else fail('Unsupported package lookup state');
  }
  if (observations.length !== candidates.length) fail('Package lookup observation array changed');
  if (candidates.some((candidate) => !byPath.has(candidate))) fail('Package lookup candidates differ');
  const ordered = Object.freeze(candidates.map((candidate) => Object.freeze(byPath.get(candidate)!)));
  const material = { format: FORMAT, scope: SCOPE, importer, specifier, observations: ordered };
  const digest = createHash('sha256').update(JSON.stringify(material)).digest('hex');
  return Object.freeze({ ...material, digest: `sha256:${digest}` });
}
