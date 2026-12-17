import { createHash } from 'node:crypto';
import { planWorkspacePackages, type CapturedWorkspacePackage, type PackageModulePlan } from './workspace-package-planner.ts';
import { observeSampledPackageResolution } from './sampled-package-resolution.ts';
import type { FilePin, FreshBunResolutionRequest } from './fresh-bun-resolution.ts';

/** A JSON document with one root and caller-captured, project-relative packages. */
export interface ObservedPackageGraphRequest {
  readonly projectDir: string;
  readonly bunPath: string;
  readonly bunSha256: string;
  readonly rootImporter: FilePin;
  readonly capturedGraphJson: string;
}
export interface ObservedRuntimeEdge {
  readonly importer: string;
  readonly specifier: string;
  readonly packageMetadataPath: string;
  readonly runtimeFilePath: string;
  readonly observationDigest: string;
}
interface ObservedPackageGraph {
  readonly format: 'biomancy.observed-package-graph/v1';
  readonly scope: 'caller-captured-graph-with-partial-bun-runtime-observations';
  readonly projectDir: string;
  readonly rootPackage: string;
  readonly planDigest: string;
  readonly observedRuntimeEdges: readonly ObservedRuntimeEdge[];
  readonly digest: string;
}

type CapturedPackage = CapturedWorkspacePackage & { directory: string; name: string; entry: string };
type Edge = { importer: FilePin; target: CapturedPackage; runtime: PackageModulePlan; specifier: string };
const FORMAT = 'biomancy.observed-package-graph/v1' as const;
const SCOPE = 'caller-captured-graph-with-partial-bun-runtime-observations' as const;
const MAX_JSON_BYTES = 24 * 1024 * 1024;
const MAX_OBSERVED_EDGES = 4;
const hash = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
function fail(message: string): never { throw new Error(message); }
function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  return actual.length === keys.length && actual.every((key, index) => key === keys[index]);
}
function relativeDirectory(value: string): void {
  if (!value || value.length > 1024 || !/^[A-Za-z0-9@._/-]+$/.test(value) || value.startsWith('/') ||
      value.split('/').some((part) => !part || part.startsWith('.'))) fail('Unsupported package directory');
}
function copyPin(value: FilePin): FilePin {
  if (!value || typeof value !== 'object') fail('Invalid root importer');
  const file = value.path, sha256 = value.sha256;
  if (typeof file !== 'string' || typeof sha256 !== 'string') fail('Invalid root importer');
  return Object.freeze({ path: file, sha256 });
}

/**
 * Plan a caller-captured package graph and attach a partial neutral-Bun sample
 * to the requested root and each distinct selected runtime bare-import site.
 * It does not capture a complete project or prove actual metadata selection,
 * declaration resolution, graph-wide atomicity, a build key, or a live update.
 */
export function observePackageGraph(request: ObservedPackageGraphRequest): ObservedPackageGraph {
  if (!request || typeof request !== 'object') fail('Invalid observed package graph request');
  const projectDir = request.projectDir, bunPath = request.bunPath, bunSha256 = request.bunSha256;
  const rootImporter = copyPin(request.rootImporter), capturedGraphJson = request.capturedGraphJson;
  if (typeof projectDir !== 'string' || typeof bunPath !== 'string' || typeof bunSha256 !== 'string' ||
      typeof capturedGraphJson !== 'string' || capturedGraphJson.length > MAX_JSON_BYTES ||
      Buffer.byteLength(capturedGraphJson, 'utf8') > MAX_JSON_BYTES) fail('Invalid observed package graph request');

  let raw: unknown;
  try { raw = JSON.parse(capturedGraphJson); } catch { return fail('Invalid captured graph JSON'); }
  if (!record(raw) || !exactKeys(raw, ['packages', 'root']) || typeof raw.root !== 'string' ||
      !Array.isArray(raw.packages) || !raw.packages.length || raw.packages.length > 32) fail('Invalid captured graph');
  const rootPackage = raw.root, captured: CapturedPackage[] = [], byName = new Map<string, CapturedPackage>();
  const directories = new Set<string>();
  for (const item of raw.packages) {
    if (!record(item) || !exactKeys(item, ['directory', 'files', 'packageJson']) ||
        typeof item.directory !== 'string' || typeof item.packageJson !== 'string' ||
        item.packageJson.length > 2 * 1024 * 1024 || !record(item.files)) {
      fail('Invalid captured graph package');
    }
    relativeDirectory(item.directory);
    const folded = item.directory.toLowerCase();
    if (directories.has(folded)) fail('Duplicate package directory');
    directories.add(folded);
    let metadata: unknown;
    try { metadata = JSON.parse(item.packageJson); } catch { return fail('Invalid captured package metadata'); }
    if (!record(metadata) || typeof metadata.name !== 'string' || !record(metadata.exports) ||
        !record(metadata.exports['.']) || typeof metadata.exports['.'].import !== 'string') fail('Invalid captured package metadata');
    const entry = metadata.exports['.'].import;
    if (!entry.startsWith('./')) fail('Invalid captured package entry');
    const pkg: CapturedPackage = { directory: item.directory, packageJson: item.packageJson,
      files: item.files as Record<string, string>, name: metadata.name, entry: entry.slice(2) };
    if (byName.has(pkg.name)) fail('Duplicate captured package name');
    byName.set(pkg.name, pkg); captured.push(pkg);
  }
  const plan = planWorkspacePackages(captured, [rootPackage]);
  const selected = plan.roots[0];
  if (!selected || selected.packageName !== rootPackage) fail('Missing selected graph root');
  const modules = new Map(selected.modules.map((item) => [item.id, item]));
  const target = (name: string): { pkg: CapturedPackage; runtime: PackageModulePlan } => {
    const pkg = byName.get(name);
    if (!pkg) return fail('Missing captured graph package');
    const id = `${name}|runtime|${pkg.entry}`;
    const runtime = modules.get(id);
    if (!runtime || runtime.packageName !== name || runtime.kind !== 'runtime' || runtime.path !== pkg.entry) {
      fail('Missing selected runtime entry');
    }
    return { pkg, runtime };
  };
  const rootTarget = target(rootPackage);
  // Different captured packages can describe the same project-relative path.
  // Check all selected metadata and module pins against one another and the
  // requested root importer, including nodes with no bare-import edges.
  const capturedHashes = new Map<string, string>(), foldedPaths = new Map<string, string>();
  const bindPath = (file: string, sha256: string): void => {
    if (!file || file.length > 1024 || !/^[A-Za-z0-9@._/-]+$/.test(file) || file.startsWith('/') ||
        file.split('/').some((part) => !part || part === '.' || part === '..')) fail('Unsupported captured project-relative path');
    const folded = file.toLowerCase(), spelling = foldedPaths.get(folded);
    if (spelling !== undefined && spelling !== file) fail('Case-folded captured path collision');
    foldedPaths.set(folded, file);
    const existing = capturedHashes.get(file);
    if (existing !== undefined && existing !== sha256) fail('Conflicting captured path hashes');
    capturedHashes.set(file, sha256);
  };
  for (const info of selected.packages) {
    const pkg = byName.get(info.name);
    if (!pkg) fail('Missing selected package metadata');
    bindPath(`${pkg.directory}/package.json`, info.manifestSha256);
  }
  for (const node of selected.modules) {
    const owner = byName.get(node.packageName);
    if (!owner) fail('Missing selected module owner');
    bindPath(`${owner.directory}/${node.path}`, node.sha256);
  }
  bindPath(rootImporter.path, rootImporter.sha256);
  const edges: Edge[] = [], seen = new Set<string>();
  const addEdge = (edge: Edge): void => {
    bindPath(edge.importer.path, edge.importer.sha256);
    const key = JSON.stringify([edge.importer.path, edge.specifier]);
    if (seen.has(key)) return;
    seen.add(key);
    if (edges.length >= MAX_OBSERVED_EDGES) fail('Observed runtime edge limit exceeded');
    edges.push(edge);
  };
  addEdge({ importer: rootImporter, target: rootTarget.pkg, runtime: rootTarget.runtime, specifier: rootPackage });
  for (const node of selected.modules) {
    if (node.kind !== 'runtime') continue;
    const owner = byName.get(node.packageName);
    if (!owner) fail('Missing captured runtime owner');
    for (const edge of node.imports) {
      if (!edge.specifier.startsWith('@')) continue;
      const selectedTarget = target(edge.specifier);
      if (!edge.targets.includes(selectedTarget.runtime.id)) fail('Runtime graph target differs');
      addEdge({ importer: { path: `${owner.directory}/${node.path}`, sha256: node.sha256 },
        target: selectedTarget.pkg, runtime: selectedTarget.runtime, specifier: edge.specifier });
    }
  }
  const packageHashes = new Map(selected.packages.map((item) => [item.name, item.manifestSha256]));
  const observations: ObservedRuntimeEdge[] = [];
  let canonicalProject: string | undefined;
  for (const edge of edges) {
    const manifestSha256 = packageHashes.get(edge.specifier);
    if (!manifestSha256) fail('Missing selected package metadata');
    const request: FreshBunResolutionRequest = { projectDir, bunPath, bunSha256, specifier: edge.specifier,
      importer: edge.importer, packageJson: { path: `${edge.target.directory}/package.json`, sha256: manifestSha256 },
      runtimeFile: { path: `${edge.target.directory}/${edge.runtime.path}`, sha256: edge.runtime.sha256 } };
    bindPath(request.packageJson.path, request.packageJson.sha256);
    bindPath(request.runtimeFile.path, request.runtimeFile.sha256);
    const sampled = observeSampledPackageResolution(request);
    if (canonicalProject !== undefined && sampled.projectDir !== canonicalProject) fail('Project path differs between observations');
    canonicalProject = sampled.projectDir;
    if (sampled.importer !== request.importer.path || sampled.specifier !== edge.specifier ||
        sampled.packageMetadataPath !== request.packageJson.path || sampled.packageMetadataSha256 !== manifestSha256 ||
        sampled.runtimeFilePath !== request.runtimeFile.path || sampled.runtimeFileSha256 !== edge.runtime.sha256) {
      fail('Sampled runtime edge differs from graph');
    }
    observations.push(Object.freeze({ importer: sampled.importer, specifier: sampled.specifier,
      packageMetadataPath: sampled.packageMetadataPath, runtimeFilePath: sampled.runtimeFilePath,
      observationDigest: sampled.digest }));
  }
  if (canonicalProject === undefined) fail('No root observation');
  const material = { format: FORMAT, scope: SCOPE, projectDir: canonicalProject, rootPackage,
    planDigest: selected.digest, observedRuntimeEdges: Object.freeze(observations) };
  return Object.freeze({ ...material, digest: `sha256:${hash(JSON.stringify(material))}` });
}
