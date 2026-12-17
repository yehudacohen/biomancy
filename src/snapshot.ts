import * as fs from 'node:fs/promises';
import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import ts from 'typescript';

interface SnapshotOptions {
  /** A local, synthetic, secret-free source project. */
  projectDir: string;
  /** Existing caller-owned directory outside projectDir; captures are not a cache. */
  destinationRoot: string;
  /** Optional selected entry. Without it, capture the supported full src tree. */
  entry?: string;
  /** Opt in to one selected packages/<name>/src entry and its same-root closure. */
  allowWorkspaceSource?: boolean;
}
export interface SnapshotFile { path: string; sha256: string; bytes: number }
/** A sampled static source reference, not evidence of package resolution. */
export class UnsupportedScopedPackageImport extends Error {
  readonly rootPackage: string;
  readonly rootImporter: Readonly<{ path: string; sha256: string }>;
  constructor(rootPackage: string, importerPath: string, importerSha256: string) {
    super(`Unsupported external or non-JavaScript import in ${importerPath}: ${rootPackage}`);
    this.name = 'UnsupportedScopedPackageImport';
    this.rootPackage = rootPackage;
    this.rootImporter = Object.freeze({ path: importerPath, sha256: importerSha256 });
  }
}
export interface Snapshot {
  snapshotId: string;
  projectDir: string;
  files: SnapshotFile[];
  parserVersion: string;
  reused: boolean;
}
interface Captured extends SnapshotFile { content: Buffer; fingerprint: string }
interface WorkspacePathGuard { paths: Map<string, string>; inodes: Map<string, string> }
/** @internal Deterministic race-test seam; application callers do not use this. */
interface TestHooks {
  afterCaptureBeforeVerify?: () => Promise<void>;
  afterLockAcquired?: () => Promise<void>;
}

const PARSER_VERSION = '5.9.3';
const MAX_FILES = 1024;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_TOTAL_BYTES = 16 * 1024 * 1024;
const LOCKFILES = ['bun.lock', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock'];
const EXCLUDED_DIRS = new Set(['.git', '.alchemy', '.biomancy', 'node_modules', 'dist', 'build', 'coverage', 'generated', '.next', '.cache']);
const COMPETING_EXTENSIONS = ['.mjs', '.js', '.mts', '.jsx', '.json', '.cts', '.cjs', '.d.ts'];
const OPTIONS = new Set(['target', 'module', 'moduleResolution', 'strict', 'types', 'lib', 'skipLibCheck', 'noUncheckedIndexedAccess', 'exactOptionalPropertyTypes', 'forceConsistentCasingInFileNames', 'isolatedModules', 'useDefineForClassFields', 'noImplicitAny', 'sourceMap', 'noEmitOnError', 'noEmit', 'noUnusedLocals', 'noUnusedParameters', 'verbatimModuleSyntax', 'noFallthroughCasesInSwitch', 'noUncheckedSideEffectImports', 'allowImportingTsExtensions', 'paths', 'jsx', 'jsxFactory', 'jsxFragmentFactory', 'jsxImportSource']);
// This deliberately narrow source subset excludes global module loaders and
// indirection through the conventional runtime-global names. It is not a
// sandbox against arbitrary code constructing equivalent access by other means.
const UNSUPPORTED_GLOBALS = new Set(['require', 'module', 'global', 'globalThis', 'process', 'Bun', 'eval', 'Function']);

function fail(message: string): never { throw new Error(message); }
function hash(value: Uint8Array | string): string { return createHash('sha256').update(value).digest('hex'); }
function manifestId(files: SnapshotFile[]): string { return `sha256:${hash(JSON.stringify({ format: 'biomancy.snapshot/v1', files }))}`; }
function within(root: string, candidate: string) { return candidate === root || candidate.startsWith(root + path.sep); }
function fingerprint(stat: { dev: number; ino: number; mode: number; size: number; mtimeMs: number; ctimeMs: number }) {
  return [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
}
function validateRelative(relative: string): void {
  if (!relative || path.posix.isAbsolute(relative) || relative.includes('\\') || relative.includes(':') ||
      relative.split('/').some((p) => !p || p === '.' || p === '..') || /[\x00-\x1f\x7f]/.test(relative)) {
    fail('Unsupported project-relative path');
  }
}
function validateSourcePath(relative: string, sourceRoot = 'src'): void {
  validateRelative(relative);
  const segments = relative.split('/');
  const excluded = (part: string) => EXCLUDED_DIRS.has(sourceRoot === 'src' ? part : part.toLowerCase());
  if (!relative.startsWith(sourceRoot + '/') || segments.some(excluded) ||
      !/\.tsx?$/.test(relative) || relative.endsWith('.d.ts') || /(?:^|[._-])generated\.tsx?$/i.test(relative)) {
    fail(`Unsupported selected source: ${relative}`);
  }
  if (segments.some((part) => /^(?:\.env(?:\..*)?|.*\.(?:pem|key|p12|pfx)|id_rsa|(?:.*[._-])?(?:secret|credentials?|password|token|private[_-]?key)(?:[._-].*)?)$/i.test(part))) {
    fail('Secret-like source path is unsupported');
  }
}

/** @internal Refuse common case/normalization collisions in workspace output paths. */
export function validateWorkspacePublicationPaths(paths: readonly string[]): void {
  const names = new Map<string, { spelling: string; file: boolean }>();
  for (const path of paths) {
    const parts = path.split('/');
    for (let count = 1; count <= parts.length; count++) {
      const spelling = parts.slice(0, count).join('/');
      const folded = spelling.normalize('NFC').toLowerCase(), file = count === parts.length;
      const prior = names.get(folded);
      if (prior && (prior.spelling !== spelling || prior.file !== file || file)) {
        fail(`Conflicting workspace publication path: ${spelling}`);
      }
      names.set(folded, { spelling, file });
    }
  }
}

/** @internal Validate the supported in-project tsconfig paths subset. */
export function parseSupportedPathAliases(value: unknown): ReadonlyMap<string, string> {
  if (value === undefined) return new Map();
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('Unsupported tsconfig paths');
  const aliases = new Map<string, string>();
  for (const [name, targets] of Object.entries(value)) {
    // These root patterns have a single unambiguous project-local target.
    // Other wildcard layouts and fallback arrays remain unsupported.
    if ((name === '@/*' || name === '#/*') && Array.isArray(targets) && targets.length === 1 &&
        (targets[0] === './src/*' || targets[0] === 'src/*')) {
      aliases.set(name, 'src/*');
      continue;
    }
    const parts = name.split('/');
    const validPart = (part: string) => /^[A-Za-z0-9._-]+$/.test(part) && part !== '.' && part !== '..';
    const scoped = name.startsWith('@');
    if (name.length > 253 || parts.some((part, index) => !validPart(scoped && index === 0 ? part.slice(1) : part)) ||
        (scoped && parts.length < 2) || !Array.isArray(targets) || targets.length !== 1 ||
        typeof targets[0] !== 'string') fail('Unsupported tsconfig paths');
    const target = targets[0].startsWith('./') ? targets[0].slice(2) : targets[0];
    if (!/^[A-Za-z0-9._/-]+$/.test(target)) fail('Unsupported tsconfig paths');
    validateSourcePath(target);
    aliases.set(name, target);
  }
  return aliases;
}
function validateNoKnownSecrets(relative: string, bytes: Buffer) {
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) fail(`Unsupported non-UTF-8 input: ${relative}`);
  if (/-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/.test(text) ||
      /\b(?:sk-(?:proj-|live-)?[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|AKIA[A-Z0-9]{16})\b/.test(text) ||
      /\b(?:api[_-]?key|secret|access[_-]?token|password|_authToken)\s*[:=]\s*["'][^"'\r\n]{8,}["']/i.test(text) ||
      /https?:\/\/[^\s/@:]+:[^\s/@]+@/i.test(text)) {
    fail(`Known credential-like content refused in ${relative}`);
  }
}

async function rejectSymlinkPath(root: string, relative: string, workspace?: WorkspacePathGuard): Promise<string> {
  validateRelative(relative);
  let current = root;
  const parts = relative.split('/');
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    const stat = await fs.lstat(current);
    if (stat.isSymbolicLink()) fail(`Symlink in selected input: ${relative}`);
    if (index < parts.length - 1 && !stat.isDirectory()) fail(`Non-directory in selected input: ${relative}`);
    if (workspace) {
      const logical = parts.slice(0, index + 1).join('/');
      const identity = `${stat.dev}:${stat.ino}`;
      const priorIdentity = workspace.paths.get(logical), priorPath = workspace.inodes.get(identity);
      if ((priorIdentity !== undefined && priorIdentity !== identity) || (priorPath !== undefined && priorPath !== logical)) {
        fail(`Aliased or changed workspace path: ${logical}`);
      }
      workspace.paths.set(logical, identity); workspace.inodes.set(identity, logical);
    }
  }
  const canonical = await fs.realpath(current);
  if (!within(root, canonical)) fail(`Input escapes project: ${relative}`);
  // Workspace exclusions also apply to the actual spelling returned by the
  // filesystem, not only the requested spelling on case-insensitive volumes.
  if (workspace && path.relative(root, canonical).split(path.sep).some((part) => EXCLUDED_DIRS.has(part.toLowerCase()))) {
    fail(`Excluded workspace path: ${relative}`);
  }
  return current;
}

async function readInput(root: string, relative: string, workspace?: WorkspacePathGuard): Promise<Captured> {
  const file = await rejectSymlinkPath(root, relative, workspace);
  const linkStat = await fs.lstat(file);
  if (!linkStat.isFile() || linkStat.size > MAX_FILE_BYTES) fail(`Unsupported input file: ${relative}`);
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = await handle.stat();
    if (!before.isFile() || fingerprint(before) !== fingerprint(linkStat)) fail(`Input changed while opening; retry: ${relative}`);
    const content = await handle.readFile();
    const after = await handle.stat();
    const resolvedAgain = await rejectSymlinkPath(root, relative, workspace);
    const pathStat = await fs.lstat(resolvedAgain);
    if (content.length > MAX_FILE_BYTES || fingerprint(before) !== fingerprint(after) || fingerprint(after) !== fingerprint(pathStat)) {
      fail(`Input changed while reading; retry: ${relative}`);
    }
    validateNoKnownSecrets(relative, content);
    return { path: relative, sha256: hash(content), bytes: content.length, content, fingerprint: fingerprint(after) };
  } finally { await handle.close(); }
}

function parseJson(input: Captured): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(input.content.toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value as Record<string, unknown>;
  } catch { return fail(`Unsupported JSON input: ${input.path}`); }
}

/** Parse one self-contained config using TypeScript without reading the filesystem. */
export function parseProjectConfig(text: string): { config: Record<string, unknown>; options: ts.CompilerOptions } {
  const json = ts.parseConfigFileTextToJson('tsconfig.json', text);
  if (json.error || !json.config || typeof json.config !== 'object' || Array.isArray(json.config)) {
    fail('Invalid TypeScript config');
  }
  const config = json.config as Record<string, unknown>;
  if (config.extends !== undefined || config.references !== undefined) fail('Extended or referenced tsconfig is not yet supported');
  const parsed = ts.parseJsonConfigFileContent(structuredClone(config), {
    useCaseSensitiveFileNames: true, readDirectory: () => [], fileExists: () => false, readFile: () => undefined,
  }, '/', undefined, '/tsconfig.json');
  const error = parsed.errors.find((diagnostic) => diagnostic.code !== 18003);
  if (error) fail(`Invalid TypeScript config: ${ts.flattenDiagnosticMessageText(error.messageText, '\n')}`);
  return { config, options: parsed.options };
}

function validatePackage(input: Captured): Record<string, unknown> {
  const pkg = parseJson(input);
  // These fields are copied and hashed as data. They do not authorize package
  // resolution, package-manager scripts, or access to installed dependencies:
  // imports() admits relative source and the explicitly lowered alias subset.
  const allowed = new Set(['name', 'version', 'private', 'type', 'files', 'sideEffects', 'exports', 'scripts',
    'dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies', 'applik8s', 'imports',
    'overrides', 'packageManager', 'patchedDependencies', 'pnpm', 'workspaces']);
  if (Object.keys(pkg).some((key) => !allowed.has(key)) || pkg.type !== 'module') {
    fail('Unsupported package metadata or dependencies');
  }
  for (const key of ['scripts', 'dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
    const value = pkg[key];
    if (value !== undefined && (!value || typeof value !== 'object' || Array.isArray(value) ||
        Object.entries(value).some(([name, item]) => !name || typeof item !== 'string' || !item))) {
      fail(`Unsupported package ${key}`);
    }
  }
  // These extra fields admit only simple data shapes. Keeping an imports map
  // does not generally resolve specifiers.
  for (const key of ['applik8s', 'imports', 'overrides', 'patchedDependencies']) {
    const value = pkg[key];
    if (value !== undefined && (!value || typeof value !== 'object' || Array.isArray(value) ||
        Object.entries(value).some(([name, item]) => !name || typeof item !== 'string' || !item))) {
      fail(`Unsupported package ${key}`);
    }
  }
  if (pkg.packageManager !== undefined && (typeof pkg.packageManager !== 'string' || !pkg.packageManager)) {
    fail('Unsupported package packageManager');
  }
  if (pkg.workspaces !== undefined && (!Array.isArray(pkg.workspaces) ||
      pkg.workspaces.some((item) => typeof item !== 'string' || !item))) {
    fail('Unsupported package workspaces');
  }
  if (pkg.pnpm !== undefined) {
    const pnpm = pkg.pnpm;
    if (!pnpm || typeof pnpm !== 'object' || Array.isArray(pnpm) ||
        Object.keys(pnpm).some((key) => key !== 'onlyBuiltDependencies')) fail('Unsupported package pnpm');
    const onlyBuilt = (pnpm as Record<string, unknown>).onlyBuiltDependencies;
    if (onlyBuilt !== undefined && (!Array.isArray(onlyBuilt) ||
        onlyBuilt.some((item) => typeof item !== 'string' || !item))) fail('Unsupported package pnpm');
  }
  if (pkg.files !== undefined && (!Array.isArray(pkg.files) || pkg.files.some((item) => typeof item !== 'string'))) {
    fail('Unsupported package files');
  }
  if (pkg.sideEffects !== undefined && typeof pkg.sideEffects !== 'boolean' &&
      (!Array.isArray(pkg.sideEffects) || pkg.sideEffects.some((item) => typeof item !== 'string'))) {
    fail('Unsupported package sideEffects');
  }
  return pkg;
}

function validateConfig(input: Captured): { aliases: ReadonlyMap<string, string>; allowTsExtensions: boolean } {
  const { config, options: parsedOptions } = parseProjectConfig(input.content.toString('utf8'));
  if (Object.keys(config).some((key) => !['compilerOptions', 'include', 'exclude'].includes(key))) {
    fail('Unsupported tsconfig field, extends, files or project reference');
  }
  const opts = config.compilerOptions;
  if (!opts || typeof opts !== 'object' || Array.isArray(opts)) fail('Compiler options are required');
  const options = opts as Record<string, unknown>;
  if (Object.keys(options).some((key) => !OPTIONS.has(key))) fail('Unsupported compiler option');
  if (parsedOptions.module !== ts.ModuleKind.ESNext || parsedOptions.moduleResolution !== ts.ModuleResolutionKind.Bundler) {
    fail('Snapshot subset requires ESNext and Bundler');
  }
  for (const name of ['noEmit', 'noUnusedLocals', 'noUnusedParameters', 'verbatimModuleSyntax',
    'noFallthroughCasesInSwitch', 'noUncheckedSideEffectImports', 'allowImportingTsExtensions']) {
    if (options[name] !== undefined && typeof options[name] !== 'boolean') fail(`Unsupported compiler option ${name}`);
  }
  if (options.allowImportingTsExtensions === true && options.noEmit !== true) {
    fail('allowImportingTsExtensions requires a non-emitting input configuration');
  }
  for (const name of ['include', 'exclude']) {
    const value = config[name];
    if (value !== undefined && (!Array.isArray(value) || value.some((v) => typeof v !== 'string' || v.startsWith('/') || v.includes('..') || v.includes('\\')))) {
      fail(`Unsupported tsconfig ${name}`);
    }
  }
  return { aliases: parseSupportedPathAliases(options.paths), allowTsExtensions: options.allowImportingTsExtensions === true };
}

async function imports(input: Captured, aliases: ReadonlyMap<string, string>,
  packageImports: unknown, allowTsExtensions: boolean, sourceRoot: string,
  select: (base: string, directoryIndex: boolean) => Promise<{ source: string; competitors: string[] }>
): Promise<{ sources: string[]; competitors: string[]; rewritten?: Buffer }> {
  const source = ts.createSourceFile(input.path, input.content.toString('utf8'), ts.ScriptTarget.Latest, true,
    input.path.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  if (/^\s*(?:\/\/|\/\*|\*)\s*(?:@generated|auto-generated|generated file|do not edit)\b/im.test(input.content.toString('utf8'))) {
    fail(`Generated source is unsupported: ${input.path}`);
  }
  if ((source as ts.SourceFile & { parseDiagnostics?: readonly unknown[] }).parseDiagnostics?.length ||
      source.referencedFiles.length || source.typeReferenceDirectives.length || source.libReferenceDirectives.length) {
    fail(`Unsupported source syntax or reference: ${input.path}`);
  }
  const found: string[] = [];
  const competitors = new Set<string>();
  const choose = async (base: string, directoryIndex: boolean) => {
    const selected = await select(base, directoryIndex);
    for (const competitor of selected.competitors) competitors.add(competitor);
    return selected.source;
  };
  const replacements: { start: number; end: number; text: string }[] = [];
  const rewrite = (specifier: ts.StringLiteral, selected: string) => {
    let target = path.posix.relative(path.posix.dirname(input.path), selected.replace(/\.tsx?$/, '.js'));
    if (!target.startsWith('./') && !target.startsWith('../')) target = './' + target;
    const start = specifier.getStart(source), end = specifier.end;
    const quote = source.text[start];
    if (quote !== "'" && quote !== '"') fail('Unsupported import literal');
    replacements.push({ start, end, text: quote + target + quote });
  };
  const add = async (specifier: ts.Expression | ts.TypeNode | undefined) => {
    if (!specifier || !ts.isStringLiteral(specifier)) {
      fail(`Unsupported external or non-JavaScript import in ${input.path}`);
    }
    // A raw percent escape has different meaning in a file URL from its
    // lexical filesystem name (e.g. "%61" names "a" to a URL loader).
    // Refuse it before resolving a different, merely lexical source path.
    if (specifier.text.includes('%') || specifier.text.includes('\\') || specifier.text.includes('?') ||
        (specifier.text.includes('#') && (!specifier.text.startsWith('#/') || specifier.text.slice(1).includes('#')))) {
      fail('Unsupported import path');
    }
    const relative = specifier.text.startsWith('./') || specifier.text.startsWith('../');
    let candidate: string;
    if (relative && specifier.text.endsWith('.js')) {
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(input.path), specifier.text));
      candidate = await choose(resolved.slice(0, -3), false);
    } else if (relative && /\.tsx?$/.test(specifier.text)) {
      const parts = specifier.text.split('/');
      let prefix = 0;
      if (parts[0] === '.') prefix = 1;
      else while (parts[prefix] === '..') prefix++;
      const tail = parts.slice(prefix);
      if (!allowTsExtensions || !prefix || !tail.length || tail.some((part) => !part || part === '.' || part === '..') ||
          !/^[A-Za-z0-9._/-]+$/.test(specifier.text) || path.posix.basename(specifier.text).startsWith('.')) {
        fail('Unsupported explicit TypeScript import');
      }
      candidate = path.posix.normalize(path.posix.join(path.posix.dirname(input.path), specifier.text));
      validateSourcePath(candidate, sourceRoot);
      rewrite(specifier, candidate);
    } else if (relative) {
      // Keep the supported relative spelling unambiguous before selecting it.
      const parts = specifier.text.split('/');
      let prefix = 0;
      if (parts[0] === '.') prefix = 1;
      else while (parts[prefix] === '..') prefix++;
      const tail = parts.slice(prefix);
      if (!prefix || !tail.length || tail.some((part) => !part || part === '.' || part === '..') ||
          !/^[A-Za-z0-9._/-]+$/.test(specifier.text) || specifier.text.endsWith('/') ||
          path.posix.extname(specifier.text) !== '' || path.posix.basename(specifier.text).startsWith('.')) {
        fail('Unsupported extensionless relative import');
      }
      candidate = await choose(path.posix.normalize(path.posix.join(path.posix.dirname(input.path), specifier.text)), true);
      rewrite(specifier, candidate);
    } else {
      let selected = aliases.get(specifier.text);
      const pattern = specifier.text.startsWith('@/') ? '@/*' : specifier.text.startsWith('#/') ? '#/*' : undefined;
      if (!selected && pattern && aliases.has(pattern)) {
        if (pattern === '#/*') {
          if (!packageImports || typeof packageImports !== 'object' || Array.isArray(packageImports) ||
              (packageImports as Record<string, unknown>)['#/*'] !== './src/*' ||
              Object.keys(packageImports).some((key) => key.startsWith('#/') && key !== '#/*')) {
            fail('Unsupported conflicting package imports');
          }
        }
        const tail = specifier.text.slice(2);
        const extension = path.posix.extname(tail);
        if (!/^[A-Za-z0-9._/-]+$/.test(tail) || tail.endsWith('/') ||
            (extension !== '' && extension !== '.js' && !(allowTsExtensions && (extension === '.ts' || extension === '.tsx'))) ||
            path.posix.basename(tail).startsWith('.')) {
          fail('Unsupported wildcard import path');
        }
        selected = extension === '.ts' || extension === '.tsx' ? 'src/' + tail
          : await choose('src/' + (tail.endsWith('.js') ? tail.slice(0, -3) : tail), !tail.endsWith('.js'));
      }
      if (!selected) {
        // This is only a captured source reference; the package and the
        // importer's continued currentness still need independent validation.
        const scopedRoot = specifier.text.length <= 214 &&
          /^@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/.test(specifier.text);
        const compatibleImporter = input.path.length <= 1024 && /^[A-Za-z0-9@._/-]+$/.test(input.path) &&
          input.path.split('/').every((part) => !!part && !part.startsWith('.') &&
            part.toLowerCase() !== 'environment-watch-custody.test.ts');
        if (scopedRoot && compatibleImporter) {
          throw new UnsupportedScopedPackageImport(specifier.text, input.path, input.sha256);
        }
        fail(`Unsupported external or non-JavaScript import in ${input.path}`);
      }
      candidate = selected;
      rewrite(specifier, selected);
    }
    validateSourcePath(candidate, sourceRoot);
    found.push(candidate);
  };
  const specifiers: (ts.Expression | ts.TypeNode | undefined)[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isIdentifier(node) && UNSUPPORTED_GLOBALS.has(node.text)) fail(`Unsupported global or module loader in ${input.path}`);
    if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && node.text === 'require') {
      fail(`Indirect module loader access is unsupported in ${input.path}`);
    }
    if (ts.isImportDeclaration(node)) specifiers.push(node.moduleSpecifier);
    if (ts.isExportDeclaration(node) && node.moduleSpecifier) specifiers.push(node.moduleSpecifier);
    if (ts.isImportEqualsDeclaration(node) || ts.isModuleDeclaration(node)) fail(`Unsupported module declaration in ${input.path}`);
    if (ts.isImportTypeNode(node)) {
      if (!ts.isLiteralTypeNode(node.argument)) fail(`Unsupported import type in ${input.path}`);
      specifiers.push(node.argument.literal);
    }
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        ts.isIdentifier(node.expression) && node.expression.text === 'require')) fail(`Dynamic import/require is unsupported in ${input.path}`);
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'require') fail(`Require is unsupported in ${input.path}`);
    ts.forEachChild(node, visit);
  };
  visit(source);
  for (const specifier of specifiers) await add(specifier);
  if (!replacements.length) return { sources: found, competitors: [...competitors] };
  let rewritten = source.text;
  for (const replacement of replacements.sort((a, b) => b.start - a.start)) {
    rewritten = rewritten.slice(0, replacement.start) + replacement.text + rewritten.slice(replacement.end);
  }
  return { sources: found, competitors: [...competitors], rewritten: Buffer.from(rewritten, 'utf8') };
}

async function listSources(root: string): Promise<string[]> {
  const result: string[] = [];
  async function visit(relative: string): Promise<void> {
    const directory = await rejectSymlinkPath(root, relative);
    const names = (await fs.readdir(directory)).sort();
    for (const name of names) {
      if (EXCLUDED_DIRS.has(name)) continue;
      const next = `${relative}/${name}`;
      const stat = await fs.lstat(path.join(directory, name));
      if (stat.isSymbolicLink()) fail(`Symlink in source tree: ${next}`);
      if (stat.isDirectory()) await visit(next);
      else if (stat.isFile()) { validateSourcePath(next); result.push(next); }
      else fail(`Unsupported source tree entry: ${next}`);
    }
  }
  await visit('src');
  return result;
}

/** Copy a narrow local TypeScript snapshot. No atomic multi-file claim is made. */
export async function captureSnapshot(options: SnapshotOptions, hooks?: TestHooks): Promise<Snapshot> {
  const entry = options.entry, allowWorkspaceSource = options.allowWorkspaceSource;
  if (entry !== undefined && (typeof entry !== 'string' || entry.length === 0)) {
    fail('Snapshot entry must be a non-empty project-relative path');
  }
  if (allowWorkspaceSource !== undefined && typeof allowWorkspaceSource !== 'boolean') {
    fail('Invalid workspace source option');
  }
  if (allowWorkspaceSource && entry === undefined) fail('Workspace source capture requires an explicit entry');
  const workspace = allowWorkspaceSource && entry?.match(/^packages\/([A-Za-z0-9_-][A-Za-z0-9._-]*)\/src\//);
  const workspacePackageRoot = workspace ? `packages/${workspace[1]}` : undefined;
  const sourceRoot = workspacePackageRoot ? `${workspacePackageRoot}/src` : 'src';
  const workspaceGuard: WorkspacePathGuard | undefined = workspacePackageRoot ? { paths: new Map(), inodes: new Map() } : undefined;
  if (ts.version !== PARSER_VERSION) fail(`Snapshot parser must be TypeScript ${PARSER_VERSION}`);
  if ((await fs.lstat(options.projectDir)).isSymbolicLink()) fail('Project root must not be a symlink');
  if ((await fs.lstat(options.destinationRoot)).isSymbolicLink()) fail('Snapshot destination must not be a symlink');
  const root = await fs.realpath(options.projectDir);
  const destination = await fs.realpath(options.destinationRoot);
  if (!(await fs.stat(root)).isDirectory() || !(await fs.stat(destination)).isDirectory() || within(root, destination)) {
    fail('Snapshot destination must be an existing directory outside the project');
  }
  const captured = new Map<string, Captured>();
  let total = 0;
  async function add(relative: string) {
    const present = captured.get(relative);
    if (present) return present;
    if (captured.size >= MAX_FILES) fail('Snapshot has too many files');
    const file = await readInput(root, relative, workspaceGuard);
    total += file.bytes;
    if (total > MAX_TOTAL_BYTES) fail('Snapshot exceeds size limit');
    captured.set(relative, file);
    return file;
  }
  const pkg = validatePackage(await add('package.json'));
  const config = validateConfig(await add('tsconfig.json'));
  if (await fs.lstat(path.join(root, 'bun.lockb')).then(() => true, (e: NodeJS.ErrnoException) => e.code === 'ENOENT' ? false : Promise.reject(e))) {
    fail('Binary lockfiles are unsupported');
  }
  for (const lock of LOCKFILES) {
    if (await fs.lstat(path.join(root, lock)).then(() => true, (e: NodeJS.ErrnoException) => e.code === 'ENOENT' ? false : Promise.reject(e))) await add(lock);
  }
  const initialTree = entry === undefined ? await listSources(root) : undefined;
  const pending = entry === undefined ? [...initialTree!] : [entry];
  const visited = new Set<string>();
  const sourceDirectories = new Map<string, boolean>();
  const rewritten = new Map<string, Buffer>();
  const competingPaths = new Set<string>();
  async function statIfPresent(relative: string) {
    try {
      const checked = await rejectSymlinkPath(root, relative, workspaceGuard);
      return await fs.lstat(checked);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }
  async function checkCompetitors(paths: Iterable<string>) {
    for (const relative of paths) {
      validateRelative(relative);
      if (await statIfPresent(relative)) fail(`Competing source path is unsupported: ${relative}`);
    }
  }
  async function selectSource(base: string, directoryIndex: boolean): Promise<{ source: string; competitors: string[] }> {
    validateSourcePath(base + '.ts', sourceRoot);
    const baseStat = await statIfPresent(base);
    if (baseStat && !baseStat.isDirectory()) fail(`Competing source path is unsupported: ${base}`);
    const candidates = [base + '.ts', base + '.tsx', ...(directoryIndex ? [base + '/index.ts', base + '/index.tsx'] : [])];
    const present: string[] = [];
    for (const candidate of candidates) {
      const stat = await statIfPresent(candidate);
      if (stat) {
        if (!stat.isFile()) fail(`Unsupported selected source: ${candidate}`);
        present.push(candidate);
      }
    }
    if (present.length !== 1) fail(`Missing or competing source path: ${base}`);
    const competitors = [
      ...candidates.filter((candidate) => candidate !== present[0]),
      ...COMPETING_EXTENSIONS.map((suffix) => base + suffix),
      ...(directoryIndex ? ['.d.ts', '.js', '.jsx'].map((suffix) => `${base}/index${suffix}`).concat(`${base}/package.json`) : []),
    ];
    return { source: present[0], competitors };
  }
  while (pending.length) {
    const next = pending.pop()!;
    validateSourcePath(next, sourceRoot);
    if (visited.has(next)) continue;
    visited.add(next);
    // Only the selected workspace root may carry nested package metadata.
    // All other ancestor absences remain part of this sampled capture.
    for (let directory = path.posix.dirname(next); directory !== '.'; directory = path.posix.dirname(directory)) {
      const nestedPackage = `${directory}/package.json`;
      const checkedDirectory = await rejectSymlinkPath(root, directory, workspaceGuard);
      const expected = directory === workspacePackageRoot;
      sourceDirectories.set(directory, expected);
      const exists = await fs.lstat(path.join(checkedDirectory, 'package.json')).then(() => true, (e: NodeJS.ErrnoException) => e.code === 'ENOENT' ? false : Promise.reject(e));
      if (expected) {
        if (!exists) fail(`Selected workspace package metadata is required: ${nestedPackage}`);
        validatePackage(await add(nestedPackage));
      } else if (exists) fail(`Nested package metadata is unsupported: ${nestedPackage}`);
    }
    const file = await add(next);
    let selected: Awaited<ReturnType<typeof imports>>;
    try {
      selected = await imports(file, config.aliases, pkg.imports, config.allowTsExtensions, sourceRoot, selectSource);
    } catch (error) {
      if (error instanceof UnsupportedScopedPackageImport) {
        // The downstream capture accepts only a canonical importer spelling.
        // Preserve the old generic refusal if this source was reached through
        // a case or normalization alias; it is still not supported for Build.
        const requested = path.join(root, ...file.path.split('/'));
        if (await fs.realpath(requested) !== requested) {
          throw new Error(`Unsupported external or non-JavaScript import in ${file.path}`, { cause: error });
        }
      }
      throw error;
    }
    for (const competitor of selected.competitors) {
      competingPaths.add(competitor);
      if (competingPaths.size > MAX_FILES * 16) fail('Snapshot has too many competing paths');
    }
    // Check when an import is discovered, before queuing its target. This is
    // still a sampled check: another writer can change files between reads.
    await checkCompetitors(selected.competitors);
    pending.push(...selected.sources);
    if (selected.rewritten) rewritten.set(next, selected.rewritten);
  }
  if (visited.size === 0) fail('Snapshot has no source files');
  await checkCompetitors(competingPaths);
  if (hooks?.afterCaptureBeforeVerify) await hooks.afterCaptureBeforeVerify();
  await checkCompetitors(competingPaths);
  if (initialTree && JSON.stringify(initialTree) !== JSON.stringify(await listSources(root))) fail('Source tree changed during capture; retry');
  for (const [directory, expected] of sourceDirectories) {
    const checkedDirectory = await rejectSymlinkPath(root, directory, workspaceGuard);
    const exists = await fs.lstat(path.join(checkedDirectory, 'package.json')).then(() => true, (e: NodeJS.ErrnoException) => e.code === 'ENOENT' ? false : Promise.reject(e));
    if (exists !== expected) fail('Nested package metadata changed during capture; retry');
  }
  for (const old of captured.values()) {
    let latest: Captured;
    try { latest = await readInput(root, old.path, workspaceGuard); }
    catch { return fail(`Input changed during capture; retry: ${old.path}`); }
    if (latest.sha256 !== old.sha256 || latest.fingerprint !== old.fingerprint) fail(`Input changed during capture; retry: ${old.path}`);
  }
  // Lockfiles can appear after discovery; do not publish if the set moved.
  for (const lock of [...LOCKFILES, 'bun.lockb']) {
    const exists = await fs.lstat(path.join(root, lock)).then(() => true, (e: NodeJS.ErrnoException) => e.code === 'ENOENT' ? false : Promise.reject(e));
    if (exists !== captured.has(lock)) fail('Lockfile set changed during capture; retry');
  }
  const published: { path: string; sha256: string; bytes: number; content: Buffer }[] = [];
  for (const file of captured.values()) {
    const output = rewritten.get(file.path);
    if (!output) published.push(file);
    else {
      if (output.length > MAX_FILE_BYTES) fail('Rewritten source exceeds size limit');
      published.push({ path: file.path, sha256: hash(output), bytes: output.length, content: output });
      published.push({ path: `.biomancy/original-source/${file.path}`, sha256: file.sha256, bytes: file.bytes, content: file.content });
    }
  }
  if (published.length > MAX_FILES || published.reduce((sum, file) => sum + file.bytes, 0) > MAX_TOTAL_BYTES) {
    fail('Snapshot exceeds size limit');
  }
  // Refuse file and directory prefix spellings that common normalization can
  // merge before reserving a content-addressed name.
  if (workspaceGuard) validateWorkspacePublicationPaths(published.map((item) => item.path));
  const files = published.map(({ path, sha256, bytes }) => ({ path, sha256, bytes })).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const snapshotId = manifestId(files);
  const digest = snapshotId.slice('sha256:'.length);
  const projectDir = path.join(destination, `snapshot-${digest}`);
  const lock = path.join(destination, `.snapshot-${digest}.lock`);
  try { await fs.mkdir(lock, { mode: 0o700 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') fail('Snapshot is being published; retry');
    throw error;
  }
  const lockIdentity = await fs.lstat(lock);
  try {
    if (hooks?.afterLockAcquired) await hooks.afterLockAcquired();
    const result: Snapshot = { snapshotId, projectDir, files, parserVersion: ts.version, reused: true };
    const exists = await fs.lstat(projectDir).then(() => true, (e: NodeJS.ErrnoException) => e.code === 'ENOENT' ? false : Promise.reject(e));
    if (exists) {
      // Never repair, replace, or delete an existing snapshot: its custody may
      // belong to another consumer. Reuse only the exact verified bytes/modes.
      await verifySnapshot(result);
      return result;
    }
    // Exclusive creation reserves the stable name. A concurrent reader must
    // reject the writable or incomplete tree until final verification succeeds.
    await fs.mkdir(projectDir, { mode: 0o700 });
    const directories = new Set([projectDir]);
    for (const file of published) {
      const target = path.join(projectDir, ...file.path.split('/'));
      await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      for (let dir = path.dirname(target); within(projectDir, dir); dir = path.dirname(dir)) {
        directories.add(dir);
        if (dir === projectDir) break;
      }
      await fs.writeFile(target, file.content, { flag: 'wx', mode: 0o400 });
    }
    for (const dir of [...directories].sort((a, b) => b.length - a.length)) {
      await fs.chmod(dir, 0o500);
    }
    result.reused = false;
    await verifySnapshot(result);
    return result;
  } finally {
    // An interrupted publisher leaves its partial snapshot for an explicit
    // owner decision. Do not remove or repair an existing target automatically.
    const current = await fs.lstat(lock).catch(() => undefined);
    if (current && current.isDirectory() && !current.isSymbolicLink() && current.dev === lockIdentity.dev && current.ino === lockIdentity.ino) {
      await fs.rmdir(lock);
    }
  }
}

/** Verify an owned snapshot immediately before use; this is not an OS sandbox. */
export async function verifySnapshot(snapshot: Snapshot): Promise<void> {
  const sorted = [...snapshot.files].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  if (JSON.stringify(sorted) !== JSON.stringify(snapshot.files) || manifestId(sorted) !== snapshot.snapshotId || new Set(sorted.map((f) => f.path)).size !== sorted.length) {
    fail('Snapshot manifest identity mismatch');
  }
  const rootStat = await fs.lstat(snapshot.projectDir);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory() || (rootStat.mode & 0o222) !== 0) fail('Snapshot root is not read-only');
  const root = await fs.realpath(snapshot.projectDir);
  const files = new Map(sorted.map((f) => [f.path, f]));
  const dirs = new Set<string>();
  for (const file of sorted) {
    validateRelative(file.path);
    const parts = file.path.split('/');
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
  }
  let count = 0;
  async function walk(directory: string, prefix: string): Promise<void> {
    for (const name of await fs.readdir(directory)) {
      if (++count > MAX_FILES * 32) fail('Snapshot has too many entries');
      const relative = prefix ? `${prefix}/${name}` : name;
      const full = path.join(directory, name);
      const stat = await fs.lstat(full);
      if (stat.isSymbolicLink() || (stat.mode & 0o222) !== 0) fail(`Snapshot entry is not read-only: ${relative}`);
      if (stat.isDirectory() && dirs.has(relative)) await walk(full, relative);
      else if (stat.isFile() && files.has(relative)) {
        const actual = await readInput(root, relative);
        const expected = files.get(relative)!;
        if (actual.sha256 !== expected.sha256 || actual.bytes !== expected.bytes) fail(`Snapshot bytes changed: ${relative}`);
        files.delete(relative);
      } else fail(`Unexpected snapshot entry: ${relative}`);
    }
  }
  await walk(root, '');
  if (files.size) fail('Snapshot file is missing');
}
