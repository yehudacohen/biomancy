import { createHash } from 'node:crypto';
import path from 'node:path';
import { parse } from 'acorn';
import ts from 'typescript';

/** In-memory, caller-captured inputs. This planner does not read a project tree. */
export interface CapturedWorkspacePackage {
  readonly packageJson: string;
  readonly files: Readonly<Record<string, string>>;
}

export interface PackageModuleImport {
  readonly specifier: string;
  readonly targets: readonly string[];
}

export interface PackageModulePlan {
  readonly id: string;
  readonly packageName: string;
  readonly path: string;
  readonly kind: 'runtime' | 'declaration';
  readonly sha256: string;
  readonly imports: readonly PackageModuleImport[];
}

interface PackageRootPlan {
  readonly packageName: string;
  readonly digest: string;
  readonly packages: readonly { name: string; version: string; manifestSha256: string }[];
  readonly modules: readonly PackageModulePlan[];
}

interface WorkspacePackagePlan {
  readonly format: 'biomancy.workspace-package-plan/v1';
  readonly roots: readonly PackageRootPlan[];
}

type Kind = PackageModulePlan['kind'];
type PackageInfo = {
  name: string;
  version: string;
  manifestSha256: string;
  dependencies: Record<string, string>;
  files: Map<string, string>;
  foldedFiles: Set<string>;
  exports: Record<string, unknown>;
};
type Pending = { pkg: PackageInfo; file: string; kind: Kind; id: string };
const MAX_PACKAGES = 32;
const MAX_FILES = 1024;
const MAX_INPUT_BYTES = 16 * 1024 * 1024;
const MAX_SELECTED_FILES = 128;
const MAX_SELECTED_BYTES = 4 * 1024 * 1024;
const FORMAT = 'biomancy.workspace-package-plan/v1' as const;
const hash = (input: string) => createHash('sha256').update(input, 'utf8').digest('hex');
const isRecord = (input: unknown): input is Record<string, unknown> =>
  input !== null && typeof input === 'object' && !Array.isArray(input);
const validName = (name: string) => /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name) && name.length <= 214;
// This first slice selects only scoped names; unscoped names can denote Node/Bun builtins.
const selectableName = (name: string) => name.startsWith('@') && validName(name);
const validVersion = (version: string) => /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(version);
const utf8 = (input: string) => Buffer.from(input, 'utf8').toString('utf8') === input;
function fail(message: string): never { throw new Error(message); }
function filePath(input: string): void {
  if (!input || input.length > 1024 || !/^[A-Za-z0-9._/-]+$/.test(input) || input.startsWith('/') ||
      input.split('/').some((part) => !part || part === '.' || part === '..' || part.startsWith('.'))) {
    fail('Unsupported package file path');
  }
}
function validExportKey(key: string): boolean {
  if (key === '.') return true;
  if (!key.startsWith('./')) return false;
  const name = key.slice(2);
  if ((name.match(/\*/g) ?? []).length > 1 || !/^[A-Za-z0-9._*/-]+$/.test(name)) return false;
  return name.split('/').every((part) => !!part && part !== '.' && part !== '..' &&
    part.toLowerCase() !== 'node_modules' && !part.startsWith('.'));
}
function relativeImport(input: string): void {
  const parts = input.split('/');
  let prefix = 0;
  if (parts[0] === '.') prefix = 1;
  else while (parts[prefix] === '..') prefix++;
  const tail = parts.slice(prefix);
  if (!prefix || !tail.length || !/^[A-Za-z0-9._/-]+$/.test(input) || !input.endsWith('.js') ||
      tail.some((part) => !part || part === '.' || part === '..' || part.startsWith('.'))) {
    fail('Unsupported package-relative import');
  }
}
function target(input: unknown, suffix: string): string {
  if (typeof input !== 'string' || !input.startsWith('./') || !input.endsWith(suffix)) fail('Unsupported package export target');
  const value = input.slice(2);
  filePath(value);
  if (!value.startsWith('dist/')) fail('Package export must target dist');
  return value;
}
function parsePackage(input: CapturedWorkspacePackage, budget: { files: number; bytes: number }): PackageInfo {
  if (!input || typeof input.packageJson !== 'string' || input.packageJson.length > 2 * 1024 * 1024 ||
      !isRecord(input.files)) fail('Invalid captured package');
  const names = Object.keys(input.files);
  if (names.length > MAX_FILES) fail('Invalid captured package');
  if (input.packageJson.length > MAX_INPUT_BYTES - budget.bytes) fail('Package inputs exceed limits');
  const metadataBytes = Buffer.byteLength(input.packageJson, 'utf8');
  if (metadataBytes > 2 * 1024 * 1024) fail('Invalid captured package');
  if (budget.bytes + metadataBytes > MAX_INPUT_BYTES) fail('Package inputs exceed limits');
  budget.bytes += metadataBytes;
  if (!utf8(input.packageJson)) fail('Invalid captured package');
  let parsed: unknown;
  try { parsed = JSON.parse(input.packageJson); }
  catch { return fail('Package metadata must be JSON'); }
  if (!isRecord(parsed) || typeof parsed.name !== 'string' || !validName(parsed.name) ||
      typeof parsed.version !== 'string' || !validVersion(parsed.version) || parsed.type !== 'module' ||
      !isRecord(parsed.exports) || Object.hasOwn(parsed, 'browser') || Object.hasOwn(parsed, 'imports')) {
    fail('Unsupported package metadata');
  }
  if (Object.keys(parsed.exports).some((key) => !validExportKey(key))) fail('Unsupported package export map');
  const dependencies: Record<string, string> = Object.create(null);
  if (parsed.dependencies !== undefined) {
    if (!isRecord(parsed.dependencies)) fail('Unsupported package dependencies');
    for (const [name, version] of Object.entries(parsed.dependencies)) {
      if (!validName(name) || typeof version !== 'string' || !version) fail('Unsupported package dependency');
      dependencies[name] = version;
    }
  }
  const files = new Map<string, string>();
  const foldedFiles = new Set<string>();
  for (const name of names) {
    const folded = name.toLowerCase();
    const segments = folded.split('/');
    if (segments.includes('node_modules')) fail('Nested node_modules is unsupported');
    if (segments.at(-1) === 'package.json') fail('Nested package metadata is unsupported');
    filePath(name);
    if (foldedFiles.has(folded)) fail('Conflicting package file paths');
    if (++budget.files > MAX_FILES) fail('Package inputs exceed limits');
    const content = input.files[name];
    if (typeof content !== 'string' || content.length > 2 * 1024 * 1024) fail('Unsupported package file content');
    // UTF-8 byte length is at least the UTF-16 code-unit length. Stop before
    // encoding a value that cannot fit in the remaining shared budget.
    if (content.length > MAX_INPUT_BYTES - budget.bytes) fail('Package inputs exceed limits');
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes > 2 * 1024 * 1024) fail('Unsupported package file content');
    if (budget.bytes + bytes > MAX_INPUT_BYTES) fail('Package inputs exceed limits');
    budget.bytes += bytes;
    if (!utf8(content)) fail('Unsupported package file content');
    foldedFiles.add(folded); files.set(name, content);
  }
  return { name: parsed.name, version: parsed.version, manifestSha256: hash(input.packageJson),
    dependencies, files, foldedFiles, exports: parsed.exports };
}
function packageEntries(pkg: PackageInfo): { runtime: string; declaration: string } {
  const root = pkg.exports['.'];
  if (!isRecord(root) || Object.keys(root).length !== 2 || !Object.hasOwn(root, 'import') || !Object.hasOwn(root, 'types')) {
    fail('Unsupported package root exports');
  }
  const runtime = target(root.import, '.js');
  const declaration = target(root.types, '.d.ts');
  // Both a types condition and TypeScript's .js -> .d.ts substitution must
  // name the same file. This does not assert which condition was selected.
  if (declaration !== runtime.slice(0, -3) + '.d.ts') fail('Divergent runtime and declaration exports');
  return { runtime, declaration };
}
function id(pkg: PackageInfo, kind: Kind, file: string): string { return `${pkg.name}|${kind}|${file}`; }

/**
 * Plan one conservative root-export package closure from already captured
 * UTF-8 data. This does not capture files, compile, resolve arbitrary Node/Vite
 * packages, or authorize an artifact. Include the result with the snapshot,
 * compiler, configuration and runtime identities when forming a build key.
 */
export function planWorkspacePackages(inputs: readonly CapturedWorkspacePackage[], roots: readonly string[]): WorkspacePackagePlan {
  if (ts.version !== '5.9.3') fail('Package planner requires TypeScript 5.9.3');
  if (!Array.isArray(inputs) || !inputs.length || inputs.length > MAX_PACKAGES || !Array.isArray(roots) ||
      !roots.length || roots.length > MAX_PACKAGES || roots.some((name) => typeof name !== 'string' || !selectableName(name)) ||
      new Set(roots).size !== roots.length) fail('Invalid package plan inputs');
  const packages = new Map<string, PackageInfo>();
  const budget = { files: 0, bytes: 0 };
  for (const input of inputs) {
    const pkg = parsePackage(input, budget);
    if (packages.has(pkg.name)) fail('Duplicate package name');
    packages.set(pkg.name, pkg);
  }
  const queue: Pending[] = [];
  const queued = new Set<string>();
  const nodes = new Map<string, PackageModulePlan>();
  let selectedBytes = 0;
  const addFile = (pkg: PackageInfo, kind: Kind, file: string): string => {
    filePath(file);
    if (!file.startsWith('dist/') || (kind === 'runtime' ? !file.endsWith('.js') : !file.endsWith('.d.ts'))) {
      fail('Unsupported selected package file');
    }
    for (let directory = path.posix.dirname(file); directory !== '.'; directory = path.posix.dirname(directory)) {
      if (pkg.foldedFiles.has(`${directory}/package.json`.toLowerCase())) fail('Nested package metadata is unsupported');
    }
    if (kind === 'declaration') {
      // TypeScript can substitute .ts or .tsx before .d.ts for a .js import.
      // The caller must supply a complete relevant filename namespace.
      const base = file.slice(0, -5).toLowerCase();
      if (pkg.foldedFiles.has(base + '.ts') || pkg.foldedFiles.has(base + '.tsx')) {
        fail('Competing TypeScript source is unsupported');
      }
    }
    const content = pkg.files.get(file);
    if (content === undefined) fail(`Missing selected package file: ${pkg.name}/${file}`);
    const key = id(pkg, kind, file);
    if (!queued.has(key)) {
      queued.add(key); selectedBytes += Buffer.byteLength(content, 'utf8');
      if (queued.size > MAX_SELECTED_FILES || selectedBytes > MAX_SELECTED_BYTES) fail('Selected package closure exceeds limits');
      queue.push({ pkg, file, kind, id: key });
    }
    return key;
  };
  const addPackage = (name: string): string[] => {
    const pkg = packages.get(name);
    if (!pkg) fail(`Missing captured package: ${name}`);
    const entries = packageEntries(pkg);
    return [addFile(pkg, 'runtime', entries.runtime), addFile(pkg, 'declaration', entries.declaration)];
  };
  const rootTargets = new Map<string, string[]>();
  for (const name of [...roots].sort()) rootTargets.set(name, addPackage(name));
  while (queue.length) {
    const current = queue.shift()!;
    const content = current.pkg.files.get(current.file)!;
    if (current.kind === 'runtime') {
      try { parse(content, { ecmaVersion: 'latest', sourceType: 'module' }); }
      catch { fail(`Unsupported package JavaScript syntax: ${current.pkg.name}/${current.file}`); }
    }
    const source = ts.createSourceFile(current.file, content, ts.ScriptTarget.Latest, true,
      current.kind === 'runtime' ? ts.ScriptKind.JS : ts.ScriptKind.TS);
    if ((source as ts.SourceFile & { parseDiagnostics?: readonly unknown[] }).parseDiagnostics?.length ||
        source.referencedFiles.length || source.typeReferenceDirectives.length || source.libReferenceDirectives.length) {
      fail(`Unsupported package syntax or reference: ${current.pkg.name}/${current.file}`);
    }
    const imports: PackageModuleImport[] = [];
    const add = (specifier: ts.Expression | ts.TypeNode | undefined) => {
      if (!specifier || !ts.isStringLiteral(specifier)) fail('Unsupported package import literal');
      const value = specifier.text;
      let targets: string[];
      if (value.startsWith('./') || value.startsWith('../')) {
        relativeImport(value);
        let resolved = path.posix.normalize(path.posix.join(path.posix.dirname(current.file), value));
        filePath(resolved);
        if (!resolved.startsWith('dist/')) fail('Package import escapes dist');
        if (current.kind === 'declaration') resolved = resolved.slice(0, -3) + '.d.ts';
        targets = [addFile(current.pkg, current.kind, resolved)];
      } else {
        if (!selectableName(value)) fail(`Unsupported bare package import: ${value}`);
        if (!Object.hasOwn(current.pkg.dependencies, value)) fail(`Undeclared package import: ${value}`);
        const dependency = packages.get(value);
        if (!dependency) fail(`Missing captured package: ${value}`);
        const requirement = current.pkg.dependencies[value];
        if (requirement !== 'workspace:*' && requirement !== dependency.version) fail(`Unpinned package dependency: ${value}`);
        targets = addPackage(value);
      }
      imports.push({ specifier: value, targets });
    };
    const visit = (node: ts.Node): void => {
      if (ts.isImportEqualsDeclaration(node) || (current.kind === 'declaration' && ts.isModuleDeclaration(node)) ||
          (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) ||
          (ts.isIdentifier(node) && ['require', 'module', 'exports', 'eval', 'Function'].includes(node.text)) ||
          (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword)) {
        fail(`Unsupported dynamic package syntax: ${current.pkg.name}/${current.file}`);
      }
      if (ts.isImportDeclaration(node)) {
        if (node.attributes || (current.kind === 'runtime' && node.importClause?.isTypeOnly)) fail('Unsupported package import');
        add(node.moduleSpecifier);
      }
      if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
        if (node.attributes || (current.kind === 'runtime' && node.isTypeOnly)) fail('Unsupported package export');
        add(node.moduleSpecifier);
      }
      if (ts.isImportTypeNode(node)) {
        if (current.kind !== 'declaration' || !ts.isLiteralTypeNode(node.argument)) fail('Unsupported package import type');
        add(node.argument.literal);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    nodes.set(current.id, { id: current.id, packageName: current.pkg.name, path: current.file,
      kind: current.kind, sha256: hash(content), imports });
  }
  const result: PackageRootPlan[] = [];
  for (const [name, targets] of rootTargets) {
    const pending = [...targets], visited = new Set<string>();
    while (pending.length) {
      const next = pending.pop()!;
      if (visited.has(next)) continue;
      const node = nodes.get(next);
      if (!node) fail('Incomplete package closure');
      visited.add(next);
      for (const edge of node.imports) pending.push(...edge.targets);
    }
    const modules = [...visited].sort().map((key) => nodes.get(key)!);
    const usedNames = [...new Set(modules.map((node) => node.packageName))].sort();
    const usedPackages = usedNames.map((packageName) => {
      const pkg = packages.get(packageName)!;
      return { name: pkg.name, version: pkg.version, manifestSha256: pkg.manifestSha256 };
    });
    const material = { format: FORMAT, packageName: name, packages: usedPackages, modules };
    result.push({ packageName: name, digest: `sha256:${hash(JSON.stringify(material))}`, packages: usedPackages, modules });
  }
  return { format: FORMAT, roots: result };
}
