import { createHash } from 'node:crypto';
import { constants, closeSync, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync, type BigIntStats } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { observePackageGraph, type ObservedRuntimeEdge } from './observed-package-graph.ts';
import type { FilePin } from './fresh-bun-resolution.ts';

interface CapturePackageGraphInputRequest {
  readonly projectDir: string;
  /** JSON naming the root and package directories with explicit files or selected tree discovery. */
  readonly inventoryJson: string;
  /** Optionally sample a TypeScript importer that statically references the selected root. */
  readonly rootReference?: FilePin;
}
interface CapturedStaticRootReference {
  readonly format: 'biomancy.static-root-reference/v1';
  readonly specifier: string;
  readonly importer: Readonly<FilePin>;
}
interface CapturedGraphFile {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly fingerprint: string;
}
interface CapturedPackageGraphInput {
  readonly format: 'biomancy.captured-package-graph-input/v1';
  readonly projectDir: string;
  readonly rootPackage: string;
  readonly graphJson: string;
  readonly files: readonly CapturedGraphFile[];
  /** Present only when a caller opted into a sampled selected tree namespace. */
  readonly namespaceDigest?: string;
  /** Present only when the selected importer and static source reference were sampled. */
  readonly staticRootReference?: CapturedStaticRootReference;
  readonly digest: string;
}
interface CaptureAndObserveRequest extends Omit<CapturePackageGraphInputRequest, 'rootReference'> {
  readonly bunPath: string;
  readonly bunSha256: string;
  readonly rootImporter: FilePin;
  /** Explicitly bind and validate the root importer's static TypeScript reference. */
  readonly verifyRootReference?: boolean;
}
interface CapturedObservedGraph {
  readonly format: 'biomancy.captured-observed-graph/v1';
  readonly projectDir: string;
  readonly rootPackage: string;
  readonly captureDigest: string;
  readonly observedGraphDigest: string;
  readonly observedRuntimeEdges: readonly ObservedRuntimeEdge[];
  readonly staticRootReference?: CapturedStaticRootReference;
  readonly digest: string;
}
interface CaptureHooks { afterFirstScan?: () => void }
interface ObserveHooks { afterFirstCapture?: () => void; afterObservation?: () => void }
type InventoryPackage = { directory: string; files: string[] | 'discover-dist' | 'discover-out' | 'discover-type-root' };
type Inventory = { root: string; packages: InventoryPackage[] };
type Sample = CapturedGraphFile & { content: string };
const CAPTURE_FORMAT = 'biomancy.captured-package-graph-input/v1' as const;
const JOIN_FORMAT = 'biomancy.captured-observed-graph/v1' as const;
const MAX_INVENTORY_BYTES = 512 * 1024;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_BYTES = 4 * 1024 * 1024;
const MAX_FILES = 128;
const MAX_EXTENDED_DISCOVERY_FILES = 512;
const MAX_NAMESPACE_ENTRIES = 2048;
const MAX_NAMESPACE_DEPTH = 32;
const PROTECTED = 'environment-watch-custody.test.ts';
const SECRET_NAME = /^(?:\.env(?:\..*)?|.*\.(?:pem|key|p12|pfx)|id_rsa|(?:.*[._-])?(?:secret|credentials?|password|token|private[_-]?key)(?:[._-].*)?)$/i;
const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
function fail(message: string): never { throw new Error(message); }
function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  return actual.length === keys.length && actual.every((key, index) => key === keys[index]);
}
function name(value: string, allowAt: boolean): void {
  const pattern = allowAt ? /^[A-Za-z0-9@._/-]+$/ : /^[A-Za-z0-9._/-]+$/;
  if (!value || value.length > 1024 || !pattern.test(value) || value.startsWith('/') ||
      value.split('/').some((part) => !part || part.startsWith('.') || part.toLowerCase() === PROTECTED)) {
    fail('Unsupported package graph path');
  }
}
function fingerprint(info: BigIntStats): string {
  return [info.dev, info.ino, info.mode, info.size, info.mtimeNs, info.ctimeNs].join(':');
}
function parseInventory(input: string, expanded?: { maxFiles: number; allowOut: boolean; allowTypeRoot: boolean }): Inventory {
  if (input.length > MAX_INVENTORY_BYTES || Buffer.byteLength(input, 'utf8') > MAX_INVENTORY_BYTES) fail('Invalid graph inventory');
  let value: unknown;
  try { value = JSON.parse(input); } catch { return fail('Invalid graph inventory JSON'); }
  if (!record(value) || !exactKeys(value, ['packages', 'root']) || typeof value.root !== 'string' ||
      value.root.length > 214 || !/^@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/.test(value.root) ||
      !Array.isArray(value.packages) || !value.packages.length || value.packages.length > 32) fail('Invalid graph inventory');
  // A larger input budget is available only when the original request opts in
  // to extended discovery. Callers cannot directly supply the expanded options.
  const maxFiles = expanded?.maxFiles ?? (value.packages.some((pkg) => record(pkg) &&
    (pkg.files === 'discover-out' || pkg.files === 'discover-type-root')) ? MAX_EXTENDED_DISCOVERY_FILES : MAX_FILES);
  const selected: InventoryPackage[] = [], directories = new Set<string>(), paths = new Set<string>();
  const remember = (file: string) => {
    name(file, true);
    const folded = file.toLowerCase();
    if (paths.has(folded)) fail('Duplicate or case-folded graph input path');
    paths.add(folded);
    if (paths.size > maxFiles) fail('Graph input file limit exceeded');
  };
  for (const pkg of value.packages) {
    if (!record(pkg) || !exactKeys(pkg, ['directory', 'files']) || typeof pkg.directory !== 'string' ||
        (pkg.files !== 'discover-dist' && pkg.files !== 'discover-out' && pkg.files !== 'discover-type-root' &&
          (!Array.isArray(pkg.files) || !pkg.files.length || pkg.files.length > maxFiles))) {
      fail('Invalid graph inventory package');
    }
    name(pkg.directory, true);
    const folded = pkg.directory.toLowerCase();
    if (directories.has(folded)) fail('Duplicate package directory');
    directories.add(folded);
    remember(`${pkg.directory}/package.json`);
    if (pkg.files === 'discover-dist' || pkg.files === 'discover-out' || pkg.files === 'discover-type-root') {
      selected.push({ directory: pkg.directory, files: pkg.files });
      continue;
    }
    const files: string[] = [];
    for (const item of pkg.files as unknown[]) {
      if (typeof item !== 'string') fail('Invalid graph input file');
      name(item, false);
      if ((!item.startsWith('dist/') && !(expanded?.allowOut && item.startsWith('out/')) && !expanded?.allowTypeRoot) ||
          !/\.(?:js|d\.ts|ts|tsx)$/.test(item) ||
          item.split('/').some((part) => part.toLowerCase() === 'node_modules' || part.toLowerCase() === 'package.json')) {
        fail('Unsupported package graph input');
      }
      remember(`${pkg.directory}/${item}`); files.push(item);
    }
    files.sort(); selected.push({ directory: pkg.directory, files });
  }
  selected.sort((a, b) => a.directory < b.directory ? -1 : a.directory > b.directory ? 1 : 0);
  return { root: value.root, packages: selected };
}

/** Sample a selected tree without following symlinks or reading ignored maps. */
function discoverTree(root: string, directory: string, tree: 'dist' | 'out' | 'type-root', budget: { entries: number }, maxFiles: number): {
  files: string[]; namespace: readonly (readonly [string, string])[];
} {
  const files: string[] = [], namespace: (readonly [string, string])[] = [];
  const visit = (relative: string, depth: number): void => {
    if (depth > MAX_NAMESPACE_DEPTH) fail('Package namespace depth exceeds limit');
    const full = path.join(root, ...directory.split('/'), ...relative.split('/'));
    const before = lstatSync(full, { bigint: true });
    if (!before.isDirectory() || before.isSymbolicLink() || realpathSync(full) !== full) {
      fail('Package namespace directory is unavailable');
    }
    const reader = opendirSync(full), names: string[] = [];
    try {
      for (;;) {
        const entry = reader.readSync();
        if (!entry) break;
        if (++budget.entries > MAX_NAMESPACE_ENTRIES) fail('Package namespace entry limit exceeded');
        names.push(entry.name);
      }
    } finally { reader.closeSync(); }
    names.sort();
    const after = lstatSync(full, { bigint: true });
    if (!after.isDirectory() || after.isSymbolicLink() || fingerprint(before) !== fingerprint(after) ||
        realpathSync(full) !== full) fail('Package namespace changed while reading');
    namespace.push(Object.freeze([relative ? `${directory}/${relative}` : directory, fingerprint(after)]));
    const folded = new Set<string>();
    for (const item of names) {
      const next = relative ? `${relative}/${item}` : item;
      name(next, false);
      if (SECRET_NAME.test(item)) fail('Secret-like package namespace name refused');
      if (folded.has(item.toLowerCase())) fail('Case-folded package namespace collision');
      folded.add(item.toLowerCase());
      const rootMetadata = tree === 'type-root' && !relative && item === 'package.json';
      if (item.toLowerCase() === 'node_modules' || (item.toLowerCase() === 'package.json' && !rootMetadata)) {
        fail('Nested package namespace is unsupported');
      }
      const file = path.join(root, ...directory.split('/'), ...next.split('/'));
      const observed = lstatSync(file, { bigint: true });
      if (observed.isSymbolicLink() || realpathSync(file) !== file) fail('Package namespace entry is unavailable');
      const rootDocument = tree === 'type-root' && !relative && (item === 'LICENSE' || item === 'README.md');
      if (rootMetadata || rootDocument) {
        if (!observed.isFile()) fail('Package metadata or document is not a regular file');
        namespace.push(Object.freeze([`${directory}/${next}`, fingerprint(observed)]));
      } else if (observed.isDirectory()) visit(next, depth + 1);
      else if (observed.isFile()) {
        namespace.push(Object.freeze([`${directory}/${next}`, fingerprint(observed)]));
        if (/\.(?:js|d\.ts|ts|tsx)$/.test(item)) {
          if (files.length >= maxFiles) fail('Graph input file limit exceeded');
          files.push(next);
        } else if (!/\.(?:js|d\.ts)\.map$/.test(item)) {
          fail('Unsupported package namespace entry');
        }
      } else fail('Unsupported package namespace entry');
    }
  };
  visit(tree === 'type-root' ? '' : tree, 0);
  return { files: files.sort(), namespace: Object.freeze(namespace) };
}
function secretFree(text: string): void {
  if (/-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/.test(text) ||
      /\b(?:sk-(?:proj-|live-)?[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|AKIA[A-Z0-9]{16})\b/.test(text) ||
      /\b(?:api[_-]?key|secret|access[_-]?token|password|_authToken)\s*[:=]\s*["'][^"'\r\n]{8,}["']/i.test(text) ||
      /https?:\/\/[^\s/@:]+:[^\s/@]+@/i.test(text)) fail('Known credential-like package content refused');
}
function readSample(root: string, relative: string, remaining: number): Sample {
  const file = path.join(root, ...relative.split('/'));
  if (realpathSync(file) !== file) fail('Package input path must be canonical');
  const before = lstatSync(file, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink() || before.size > BigInt(MAX_FILE_BYTES) || before.size > BigInt(remaining)) {
    fail('Unsupported package input file or capture byte limit');
  }
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || fingerprint(opened) !== fingerprint(before)) fail('Package input changed while opening');
    const size = Number(opened.size), blocks: Buffer[] = [], block = Buffer.allocUnsafe(65536);
    let total = 0;
    while (true) {
      const count = readSync(fd, block, 0, Math.min(block.length, size + 1 - total), null);
      if (!count) break;
      total += count;
      if (total > size || total > MAX_FILE_BYTES) fail('Package input grew while reading');
      blocks.push(Buffer.from(block.subarray(0, count)));
    }
    const after = fstatSync(fd, { bigint: true }), named = lstatSync(file, { bigint: true });
    if (total !== size || fingerprint(opened) !== fingerprint(after) || fingerprint(after) !== fingerprint(named) ||
        realpathSync(file) !== file) fail('Package input changed while reading');
    const bytes = Buffer.concat(blocks), content = bytes.toString('utf8');
    if (!Buffer.from(content, 'utf8').equals(bytes)) fail('Package input must be UTF-8');
    secretFree(content);
    return { path: relative, sha256: hash(bytes), bytes: size, fingerprint: fingerprint(after), content };
  } finally { closeSync(fd); }
}

function copyRootReference(value: unknown): Readonly<FilePin> | undefined {
  if (value === undefined) return undefined;
  if (!record(value)) fail('Invalid static root reference');
  const importerPath = value.path, importerHash = value.sha256;
  if (typeof importerPath !== 'string' || typeof importerHash !== 'string' ||
      !/^[0-9a-f]{64}$/.test(importerHash)) fail('Invalid static root reference');
  name(importerPath, true);
  if (importerPath.split('/').some((part) => SECRET_NAME.test(part))) fail('Secret-like source path is unsupported');
  if (!importerPath.endsWith('.ts') || importerPath.endsWith('.d.ts')) fail('Static root importer must be TypeScript source');
  return Object.freeze({ path: importerPath, sha256: importerHash });
}

function assertStaticRootReference(sample: Sample, specifier: string, expected: Readonly<FilePin>): void {
  if (sample.path !== expected.path || sample.sha256 !== expected.sha256) fail('Static root importer differs from its pin');
  if (ts.version !== '5.9.3') fail('Static root reference requires TypeScript 5.9.3');
  const source = ts.createSourceFile(sample.path, sample.content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  if ((source as ts.SourceFile & { parseDiagnostics?: readonly unknown[] }).parseDiagnostics?.length) {
    fail('Static root importer has unsupported syntax');
  }
  let found = false;
  const matches = (node: ts.Node | undefined) => !!node && ts.isStringLiteral(node) && node.text === specifier;
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && matches(node.moduleSpecifier)) found = true;
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && matches(node.argument.literal)) found = true;
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (!found) fail('Selected root has no supported static source reference');
}

/** Capture named files or selected package-tree namespaces twice for a trusted cooperative project. */
export function capturePackageGraphInput(request: CapturePackageGraphInputRequest, hooks?: CaptureHooks): CapturedPackageGraphInput {
  if (!request || typeof request !== 'object') fail('Invalid package graph capture request');
  const projectDir = request.projectDir, inventoryJson = request.inventoryJson, reference = copyRootReference(request.rootReference);
  if (typeof projectDir !== 'string' || !path.isAbsolute(projectDir) || typeof inventoryJson !== 'string') {
    fail('Invalid package graph capture request');
  }
  const inventory = parseInventory(inventoryJson), root = realpathSync(projectDir);
  const includesOut = inventory.packages.some((pkg) => pkg.files === 'discover-out');
  const includesTypeRoot = inventory.packages.some((pkg) => pkg.files === 'discover-type-root');
  const maxFiles = includesOut || includesTypeRoot ? MAX_EXTENDED_DISCOVERY_FILES : MAX_FILES;
  const rootInfo = lstatSync(root, { bigint: true });
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) fail('Project root must be a directory');
  const rootFingerprint = fingerprint(rootInfo);
  const scan = () => {
    const namespace: (readonly [string, string])[] = [];
    const budget = { entries: 0 };
    const selected = inventory.packages.map((pkg) => {
      if (pkg.files !== 'discover-dist' && pkg.files !== 'discover-out' && pkg.files !== 'discover-type-root') return pkg;
      const tree = pkg.files === 'discover-out' ? 'out' : pkg.files === 'discover-type-root' ? 'type-root' : 'dist';
      const discovered = discoverTree(root, pkg.directory, tree, budget, maxFiles);
      namespace.push(...discovered.namespace);
      return { directory: pkg.directory, files: discovered.files };
    });
    // Revalidate the expanded paths and aggregate file count before reading
    // any package content, including collisions across supplied directories.
    const expanded = parseInventory(JSON.stringify({ root: inventory.root, packages: selected }),
      { maxFiles, allowOut: includesOut, allowTypeRoot: includesTypeRoot });
    if (reference) {
      const paths = expanded.packages.flatMap((pkg) => {
        if (!Array.isArray(pkg.files)) fail('Unexpanded package namespace');
        return [`${pkg.directory}/package.json`, ...pkg.files.map((file) => `${pkg.directory}/${file}`)];
      });
      if (paths.length >= maxFiles) fail('Graph input file limit exceeded');
      if (paths.some((file) => file.toLowerCase() === reference.path.toLowerCase())) fail('Duplicate graph input path');
    }
    const files: Sample[] = [], packages: { directory: string; packageJson: string; files: Record<string, string> }[] = [];
    let total = 0;
    const read = (file: string) => {
      const sample = readSample(root, file, MAX_TOTAL_BYTES - total); total += sample.bytes;
      if (total > MAX_TOTAL_BYTES) fail('Package graph capture exceeds byte limit');
      files.push(sample); return sample;
    };
    if (reference) assertStaticRootReference(read(reference.path), inventory.root, reference);
    for (const pkg of expanded.packages) {
      const packageJson = read(`${pkg.directory}/package.json`).content, inputs: Record<string, string> = Object.create(null);
      if (!Array.isArray(pkg.files)) fail('Unexpanded package namespace');
      for (const file of pkg.files) inputs[file] = read(`${pkg.directory}/${file}`).content;
      packages.push({ directory: pkg.directory, packageJson, files: inputs });
    }
    if (realpathSync(projectDir) !== root || fingerprint(lstatSync(root, { bigint: true })) !== rootFingerprint) {
      fail('Project root changed during package graph capture');
    }
    const graphJson = JSON.stringify({ root: inventory.root, packages });
    if (graphJson.length > 24 * 1024 * 1024 || Buffer.byteLength(graphJson, 'utf8') > 24 * 1024 * 1024) {
      fail('Captured graph JSON exceeds observation limit');
    }
    const namespaceDigest = namespace.length ? `sha256:${hash(JSON.stringify(namespace))}` : undefined;
    return { files, graphJson, namespaceDigest };
  };
  const first = scan(); hooks?.afterFirstScan?.(); const second = scan();
  const strip = (items: Sample[]) => items.map(({ content: _content, ...item }) => item);
  const captured = strip(first.files);
  if (JSON.stringify(captured) !== JSON.stringify(strip(second.files)) || first.graphJson !== second.graphJson ||
      first.namespaceDigest !== second.namespaceDigest) {
    fail('Package graph inputs changed during capture');
  }
  const files = Object.freeze(captured.map((item) => Object.freeze(item)));
  const staticRootReference: CapturedStaticRootReference | undefined = reference && Object.freeze({
    format: 'biomancy.static-root-reference/v1', specifier: inventory.root, importer: reference,
  });
  const material = { format: CAPTURE_FORMAT, projectDir: root, rootPackage: inventory.root, rootFingerprint,
    graphSha256: hash(first.graphJson), files,
    ...(first.namespaceDigest === undefined ? {} : { namespaceDigest: first.namespaceDigest }),
    ...(staticRootReference === undefined ? {} : { staticRootReference }) };
  return Object.freeze({ format: CAPTURE_FORMAT, projectDir: root, rootPackage: inventory.root,
    graphJson: first.graphJson, files, ...(first.namespaceDigest === undefined ? {} : { namespaceDigest: first.namespaceDigest }),
    ...(staticRootReference === undefined ? {} : { staticRootReference }),
    digest: `sha256:${hash(JSON.stringify(material))}` });
}

/** Join four file samples with the existing partial runtime observation. */
export function captureAndObservePackageGraph(request: CaptureAndObserveRequest, hooks?: ObserveHooks): CapturedObservedGraph {
  if (!request || typeof request !== 'object') fail('Invalid captured graph observation request');
  const projectDir = request.projectDir, inventoryJson = request.inventoryJson;
  const bunPath = request.bunPath, bunSha256 = request.bunSha256, pin = request.rootImporter;
  const verifyReference = request.verifyRootReference;
  const unexpectedReference = (request as CapturePackageGraphInputRequest).rootReference;
  if (typeof projectDir !== 'string' || typeof inventoryJson !== 'string' || typeof bunPath !== 'string' ||
      typeof bunSha256 !== 'string' || !pin || typeof pin !== 'object' ||
      (verifyReference !== undefined && typeof verifyReference !== 'boolean') || unexpectedReference !== undefined) {
    fail('Invalid captured graph observation request');
  }
  const pinPath = pin.path, pinHash = pin.sha256;
  if (typeof pinPath !== 'string' || typeof pinHash !== 'string') fail('Invalid captured graph root importer');
  // Preserve capture's validation order for existing invalid requests before
  // inspecting the inventory for the new, unsupported observation mode.
  if (verifyReference) copyRootReference({ path: pinPath, sha256: pinHash });
  if (!path.isAbsolute(projectDir)) fail('Invalid package graph capture request');
  const inventory = parseInventory(inventoryJson);
  if (inventory.packages.some((pkg) => pkg.files === 'discover-out')) {
    fail('Out discovery is unsupported for runtime observation');
  }
  if (inventory.packages.some((pkg) => pkg.files === 'discover-type-root')) {
    fail('Type-root discovery is unsupported for runtime observation');
  }
  const stable = Object.freeze({ projectDir, inventoryJson,
    ...(verifyReference ? { rootReference: Object.freeze({ path: pinPath, sha256: pinHash }) } : {}) });
  const before = capturePackageGraphInput(stable); hooks?.afterFirstCapture?.();
  const observed = observePackageGraph({ projectDir, bunPath, bunSha256,
    rootImporter: { path: pinPath, sha256: pinHash }, capturedGraphJson: before.graphJson });
  hooks?.afterObservation?.();
  const after = capturePackageGraphInput(stable);
  if (before.digest !== after.digest || before.graphJson !== after.graphJson || observed.projectDir !== before.projectDir ||
      observed.rootPackage !== before.rootPackage) fail('Captured package graph changed around runtime observation');
  const material = { format: JOIN_FORMAT, projectDir: before.projectDir, rootPackage: before.rootPackage,
    captureDigest: before.digest, observedGraphDigest: observed.digest, observedRuntimeEdges: observed.observedRuntimeEdges,
    ...(before.staticRootReference === undefined ? {} : { staticRootReference: before.staticRootReference }) };
  return Object.freeze({ ...material, digest: `sha256:${hash(JSON.stringify(material))}` });
}
