import { createHash } from 'node:crypto';
import { capturePackageLookup } from './capture-package-lookup.ts';
import { verifyFreshBunResolution, type FilePin, type FreshBunResolutionRequest } from './fresh-bun-resolution.ts';
import type { PackageLookupObservation } from './package-lookup-inputs.ts';

interface ObserveHooks { afterFirstCapture?: () => void; afterBunObservation?: () => void }
interface SampledPackageResolution {
  readonly format: 'biomancy.sampled-package-resolution/v1';
  readonly scope: 'project-relative-neutral-bun-only';
  readonly projectDir: string;
  readonly importer: string;
  readonly specifier: string;
  readonly packageMetadataPath: string;
  readonly packageMetadataSha256: string;
  readonly runtimeFilePath: string;
  readonly runtimeFileSha256: string;
  readonly lookupDigest: string;
  readonly bunWitnessDigest: string;
  readonly digest: string;
}
const FORMAT = 'biomancy.sampled-package-resolution/v1' as const;
const SCOPE = 'project-relative-neutral-bun-only' as const;
function fail(message: string): never { throw new Error(message); }
function copyPin(value: FilePin): FilePin {
  if (!value || typeof value !== 'object') fail('Invalid resolution file pin');
  const filePath = value.path, sha256 = value.sha256;
  if (typeof filePath !== 'string' || typeof sha256 !== 'string') fail('Invalid resolution file pin');
  return Object.freeze({ path: filePath, sha256 });
}

/**
 * Combine two sampled project-relative namespace captures with two fresh,
 * neutral-config Bun runtime resolutions for one trusted synthetic import.
 * This partial observation is not a complete build key, resolver proof,
 * atomic snapshot, security boundary or authorization to update an actor.
 */
export function observeSampledPackageResolution(request: FreshBunResolutionRequest,
  hooks?: ObserveHooks): SampledPackageResolution {
  if (!request || typeof request !== 'object') fail('Invalid sampled package resolution request');
  const projectDir = request.projectDir, bunPath = request.bunPath, bunSha256 = request.bunSha256, specifier = request.specifier;
  const importer = copyPin(request.importer), packageJson = copyPin(request.packageJson), runtimeFile = copyPin(request.runtimeFile);
  if (typeof projectDir !== 'string' || typeof bunPath !== 'string' || typeof bunSha256 !== 'string' || typeof specifier !== 'string') {
    fail('Invalid sampled package resolution request');
  }
  const stable: FreshBunResolutionRequest = Object.freeze({ projectDir, bunPath, bunSha256, specifier, importer, packageJson, runtimeFile });
  const captureOptions = Object.freeze({ projectDir, importer: importer.path, specifier });
  const before = capturePackageLookup(captureOptions);
  const present = before.plan.observations.filter((item): item is Extract<PackageLookupObservation, { state: 'present' }> => item.state === 'present');
  if (present.length !== 1) fail('Expected exactly one project-relative package candidate');
  const selected = present[0];
  if (selected.canonicalMetadataFile !== selected.canonicalPackageDir + '/package.json' || selected.metadataSha256 !== packageJson.sha256) {
    fail('Sampled package metadata differs');
  }
  hooks?.afterFirstCapture?.();
  const bun = verifyFreshBunResolution(stable);
  if (bun.projectDir !== before.projectDir || bun.importer.path !== before.plan.importer || bun.specifier !== before.plan.specifier ||
      bun.packageJson.path !== selected.canonicalMetadataFile || bun.packageJson.sha256 !== selected.metadataSha256 ||
      !bun.runtimeFile.path.startsWith(selected.canonicalPackageDir + '/')) {
    fail('Bun observation differs from sampled package');
  }
  hooks?.afterBunObservation?.();
  const after = capturePackageLookup(captureOptions);
  if (before.digest !== after.digest) fail('Package lookup changed around Bun observation');
  const material = { format: FORMAT, scope: SCOPE, projectDir: before.projectDir, importer: bun.importer.path,
    specifier, packageMetadataPath: bun.packageJson.path, packageMetadataSha256: bun.packageJson.sha256,
    runtimeFilePath: bun.runtimeFile.path, runtimeFileSha256: bun.runtimeFile.sha256,
    lookupDigest: before.digest, bunWitnessDigest: bun.digest };
  return Object.freeze({ ...material, digest: `sha256:${createHash('sha256').update(JSON.stringify(material)).digest('hex')}` });
}
