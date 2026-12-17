import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { posix } from "node:path";
import { parse } from "acorn";
import ts from "typescript";
import { artifactId } from "./runtime/host.ts";
import { parseProjectConfig, parseSupportedPathAliases } from "./snapshot.ts";

interface BuildOptions {
  /** A stable project snapshot; this function detects common concurrent edits but cannot make a mutable tree atomic. */
  projectDir: string;
  entry: string;
  compilerPath: string;
  workDir: string;
}

interface InputDigest { path: string; sha256: string }
/** Bits: 1=compiler-listed, 2=ancestor package metadata, 4=root metadata. */
type InputOriginMask = 1 | 2 | 3 | 4 | 5 | 6 | 7;
/** The adapter reads at most this many bytes from the build manifest. */
export const MAX_BUILD_MANIFEST_BYTES = 8 * 1024 * 1024;

export function serializeBuildManifest(manifest: unknown): string {
  const json = JSON.stringify(manifest);
  if (json === undefined) throw new Error("Invalid build manifest");
  const text = json + "\n";
  if (Buffer.byteLength(text, "utf8") > MAX_BUILD_MANIFEST_BYTES) throw new Error("Build manifest exceeds adapter size limit");
  return text;
}
interface ComponentBuild {
  entry: string;
  files: Record<string, string>;
  declarations: Record<string, string>;
  interfaceDigest: string;
  inputs: InputDigest[];
  /** One mask per sorted input, in the same order. */
  inputOriginMasks: InputOriginMask[];
  compiler: { version: string; sha256: string; librariesSha256: string };
  durationMs: number;
}

/** The supported native release and its TypeScript source pin for M1. */
export const SUPPORTED_TSRS_RELEASE = "0.18.0-ts7.1.0-dev.20260929";
export const SUPPORTED_TSRS_BANNER = `Version 7.1.0-dev.20260930.4 (tsrs ${SUPPORTED_TSRS_RELEASE}, microsoft/TypeScript@b85298b6a81f)`;

/** Reject accidental use of a different compiler; a banner is not artifact provenance. */
export function assertSupportedTsrs(identity: Pick<ComponentBuild["compiler"], "version">): void {
  if (identity.version !== SUPPORTED_TSRS_BANNER) {
    throw new Error(`Unsupported tsrs release; Biomancy requires ${SUPPORTED_TSRS_RELEASE}`);
  }
}

const digest = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex");
const isWithin = (root: string, path: string) => path === root || path.startsWith(root + sep);

function runCompiler(compiler: string, args: string[], cwd: string): string {
  const run = spawnSync(compiler, args, {
    cwd, encoding: "utf8", maxBuffer: 8 * 1024 * 1024,
    // Do not let unrecorded TSRS_* tuning switches change this candidate.
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      TMPDIR: process.env.TMPDIR ?? "/tmp",
      LANG: "C",
      TZ: "UTC",
      TSRS_FAST: "0",
    },
  });
  if (run.error) throw new Error(`Cannot run tsrs: ${run.error.message}`);
  if (run.status !== 0) throw new Error(`tsrs failed (exit ${run.status}):\n${run.stdout}${run.stderr}`.trim());
  return run.stdout;
}

function assertRegular(path: string): void {
  if (!lstatSync(path).isFile()) throw new Error(`Unsupported non-regular build input: ${path}`);
}

export function compilerIdentity(compilerPath: string): ComponentBuild["compiler"] {
  const path = realpathSync(compilerPath);
  assertRegular(path);
  const dir = dirname(path);
  const libraries = readdirSync(dir).filter((name) => /^lib(?:\..+)?\.d\.ts$/.test(name)).sort();
  if (!libraries.length) throw new Error("tsrs default libraries are missing beside the compiler");
  const libHash = createHash("sha256");
  for (const name of libraries) {
    const file = join(dir, name);
    assertRegular(file);
    libHash.update(name).update("\0").update(digest(readFileSync(file))).update("\0");
  }
  return {
    version: runCompiler(path, ["--version"], dir).trim(),
    sha256: digest(readFileSync(path)),
    librariesSha256: libHash.digest("hex"),
  };
}

export function declarationDigest(entry: string, declarations: Record<string, string>): string {
  if (ts.version !== "5.9.3") throw new Error("Declaration parser must be TypeScript 5.9.3");
  if (!entry.endsWith(".js")) throw new Error("Unsupported component declaration entry");
  const initial = entry.slice(0, -3) + ".d.ts";
  const pending = [initial], seen = new Set<string>();
  const artifactRoot = "/__biomancy_declarations__";
  while (pending.length) {
    const name = pending.pop()!;
    if (seen.has(name)) continue;
    if (!Object.hasOwn(declarations, name)) throw new Error(`Missing exposed declaration: ${name}`);
    const encoded = declarations[name];
    if (!name.endsWith(".d.ts") || typeof encoded !== "string" ||
        Buffer.from(encoded, "base64").toString("base64") !== encoded) throw new Error("Invalid emitted declaration");
    seen.add(name);
    const source = ts.createSourceFile(name, Buffer.from(encoded, "base64").toString("utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    if ((source as ts.SourceFile & { parseDiagnostics?: readonly unknown[] }).parseDiagnostics?.length ||
        source.referencedFiles.length || source.typeReferenceDirectives.length || source.libReferenceDirectives.length) {
      throw new Error(`Unsupported declaration syntax or reference: ${name}`);
    }
    const add = (node: ts.Node | undefined): void => {
      if (!node || !ts.isStringLiteral(node)) throw new Error(`Unsupported declaration import: ${name}`);
      const specifier = node.text;
      if (specifier.includes("%")) throw new Error(`Percent signs in import specifiers are unsupported: ${specifier}`);
      if ((!specifier.startsWith("./") && !specifier.startsWith("../")) || !specifier.endsWith(".js") ||
          specifier.includes("\\") || specifier.includes("?") || specifier.includes("#")) {
        throw new Error(`External declaration import is unsupported: ${specifier}`);
      }
      const resolved = posix.resolve(artifactRoot, posix.dirname(name), specifier);
      if (!resolved.startsWith(artifactRoot + "/")) throw new Error(`Declaration import escapes artifact: ${name}`);
      pending.push(posix.relative(artifactRoot, resolved).slice(0, -3) + ".d.ts");
    };
    const visit = (node: ts.Node): void => {
      // The source snapshot and package planner already refuse module and
      // namespace declarations. They can carry augmentations or resolution
      // edges that the static declaration-import walk does not model.
      if (ts.isModuleDeclaration(node)) throw new Error(`Module declarations are unsupported: ${name}`);
      if (ts.isImportDeclaration(node)) add(node.moduleSpecifier);
      if (ts.isExportDeclaration(node) && node.moduleSpecifier) add(node.moduleSpecifier);
      if (ts.isImportEqualsDeclaration(node)) throw new Error("CommonJS declaration is unsupported");
      if (ts.isImportTypeNode(node)) {
        if (!ts.isLiteralTypeNode(node.argument)) throw new Error("Unsupported declaration import type");
        add(node.argument.literal);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  const pairs = [...seen].sort().map((name) => [name, declarations[name]]);
  return `sha256:${digest("biomancy.interface/v1\0" + JSON.stringify(pairs))}`;
}

function emittedFiles(root: string): { files: Record<string, string>; declarations: Record<string, string> } {
  const files: Record<string, string> = Object.create(null);
  const declarations: Record<string, string> = Object.create(null);
  let total = 0;
  const visit = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile()) {
        const name = relative(root, path).split(sep).join("/");
        if (!/\.(?:js|js\.map|d\.ts)$/.test(name)) throw new Error(`Unsupported emitted file: ${name}`);
        const data = readFileSync(path);
        total += data.length;
        if (data.length > 2 * 1024 * 1024 || total > 4 * 1024 * 1024) throw new Error("Component output exceeds host byte limits");
        if (name.endsWith(".d.ts")) declarations[name] = data.toString("base64");
        else files[name] = data.toString("base64");
        if (Object.keys(files).length + Object.keys(declarations).length > 128) throw new Error("Component output exceeds host file limit");
      } else throw new Error(`Unsupported output entry: ${path}`);
    }
  };
  visit(root);
  return { files, declarations };
}

/** @internal Validate emitted module closure before publishing the build. */
export function validateClosure(files: Record<string, string>) {
  const artifactRoot = "/__biomancy_artifact_root__";
  for (const [name, encoded] of Object.entries(files)) {
    if (!name.endsWith(".js")) continue;
    const js = Buffer.from(encoded, "base64").toString("utf8");
    let tree: unknown;
    try { tree = parse(js, { ecmaVersion: "latest", sourceType: "module" }); }
    catch { throw new Error(`Emitted JavaScript is outside the supported module syntax: ${name}`); }
    const visit = (node: unknown): void => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) { for (const child of node) visit(child); return; }
      const value = node as Record<string, any>;
      // Reject CommonJS and dynamic code-generation names even when aliased.
      // This is a conservative supported subset, not a sandbox.
      if (value.type === "Identifier" && ["require", "module", "exports", "global", "globalThis", "process", "Bun", "eval", "Function"].includes(value.name)) {
        throw new Error(`Unsupported dynamic code or CommonJS reference: ${name}`);
      }
      if (value.type === "Literal" && value.value === "require") throw new Error(`Unsupported indirect module loader: ${name}`);
      if (value.type === "ImportExpression" ||
          (value.type === "CallExpression" && value.callee?.type === "Identifier" && value.callee.name === "require")) {
        throw new Error(`Dynamic import/require is unsupported: ${name}`);
      }
      if (["ImportDeclaration", "ExportNamedDeclaration", "ExportAllDeclaration"].includes(value.type) && value.source) {
        const specifier = value.source.value;
        // URL-based module loading decodes percent escapes; the lexical path
        // checked below must not name a different file than the loader.
        if (typeof specifier === "string" && specifier.includes("%")) {
          throw new Error(`Percent signs in import specifiers are unsupported: ${specifier}`);
        }
        if (typeof specifier !== "string" || (!specifier.startsWith("./") && !specifier.startsWith("../")) ||
            specifier.includes("\\") || specifier.includes("?") || specifier.includes("#")) {
          throw new Error(`External import is unsupported: ${String(specifier)}`);
        }
        const resolved = posix.resolve(artifactRoot, posix.dirname(name), specifier);
        if (!resolved.startsWith(artifactRoot + "/")) throw new Error(`Emitted import escapes the artifact: ${name} -> ${specifier}`);
        const key = posix.relative(artifactRoot, resolved);
        if (!Object.hasOwn(files, key)) throw new Error(`Emitted import is absent from the artifact: ${name} -> ${specifier}`);
      }
      for (const child of Object.values(value)) if (child && typeof child === "object") visit(child);
    };
    visit(tree);
  }
}

/** @internal Validate input options before constructing the owned build config. */
export function compilerOptionsForConfig(text: string): Record<string, unknown> {
  const { config: parsed } = parseProjectConfig(text);
  if (Object.keys(parsed).some((key) => !["compilerOptions", "include", "exclude"].includes(key))) {
    throw new Error("Unsupported tsconfig field");
  }
  const projectOptions = parsed.compilerOptions;
  if (!projectOptions || typeof projectOptions !== "object" || Array.isArray(projectOptions)) throw new Error("Compiler options are required");
  if (Object.hasOwn(projectOptions, "mapRoot")) throw new Error("tsconfig mapRoot is not supported");
  const allowedOptions = new Set(["target", "module", "moduleResolution", "strict", "types", "lib", "skipLibCheck",
    "noUncheckedIndexedAccess", "exactOptionalPropertyTypes", "forceConsistentCasingInFileNames", "isolatedModules",
    "useDefineForClassFields", "noImplicitAny", "sourceMap", "noEmitOnError", "noEmit",
    "noUnusedLocals", "noUnusedParameters", "verbatimModuleSyntax", "noFallthroughCasesInSwitch",
    "noUncheckedSideEffectImports", "allowImportingTsExtensions", "paths", "jsx", "jsxFactory", "jsxFragmentFactory", "jsxImportSource"]);
  if (Object.keys(projectOptions).some((key) => !allowedOptions.has(key))) throw new Error("Unsupported compiler option");
  parseSupportedPathAliases((projectOptions as Record<string, unknown>).paths);
  for (const name of ["noEmit", "noUnusedLocals", "noUnusedParameters", "verbatimModuleSyntax",
    "noFallthroughCasesInSwitch", "noUncheckedSideEffectImports", "allowImportingTsExtensions"]) {
    const value = (projectOptions as Record<string, unknown>)[name];
    if (value !== undefined && typeof value !== "boolean") throw new Error(`Unsupported compiler option: ${name}`);
  }
  if ((projectOptions as Record<string, unknown>).allowImportingTsExtensions === true &&
      (projectOptions as Record<string, unknown>).noEmit !== true) {
    throw new Error("allowImportingTsExtensions requires a non-emitting input configuration");
  }
  const configuredTypes = (projectOptions as Record<string, unknown>).types;
  if (configuredTypes !== undefined && (!Array.isArray(configuredTypes) || configuredTypes.some((name) => typeof name !== "string"))) {
    throw new Error("Invalid configured types");
  }
  // The synthetic snapshot has already lowered these options.
  const generatedOptions: Record<string, unknown> = { ...projectOptions, types: configuredTypes ?? [] };
  delete generatedOptions.paths;
  delete generatedOptions.allowImportingTsExtensions;
  return generatedOptions;
}

/**
 * Compile one supported component with tsrs. No cache lives here: a caller can
 * use Alchemy Command.Build to memoize the operation and persist its outputs.
 * Project config must be self-contained without extends/references; only
 * relative, statically imported source is supported by this initial slice.
 */
export async function buildComponent(options: BuildOptions): Promise<ComponentBuild> {
  const started = performance.now();
  const root = realpathSync(options.projectDir);
  const compiler = realpathSync(options.compilerPath);
  const work = realpathSync(options.workDir);
  if (isAbsolute(options.entry)) throw new Error("Component entry must be project-relative");
  const entry = resolve(root, options.entry);
  if (!isWithin(root, entry) || !/\.tsx?$/.test(entry) || entry.endsWith(".d.ts")) throw new Error("Unsupported component entry");
  const emittedEntry = relative(root, entry).split(sep).join("/").replace(/\.tsx?$/, ".js");
  // Reject an entry the host cannot accept, even before touching its path.
  artifactId(emittedEntry, { [emittedEntry]: "" });
  assertRegular(entry);
  if (!isWithin(root, realpathSync(entry))) throw new Error("Component entry escapes the project");
  const config = join(root, "tsconfig.json");
  assertRegular(config);
  const packageFile = join(root, "package.json");
  if (!existsSync(packageFile)) throw new Error("A project package.json with type=module is required");
  assertRegular(packageFile);
  try {
    if (JSON.parse(readFileSync(packageFile, "utf8")).type !== "module") throw new Error();
  } catch { throw new Error("A project package.json with type=module is required"); }
  const configBytes = readFileSync(config);
  const generatedOptions = compilerOptionsForConfig(configBytes.toString("utf8"));
  const tmp = mkdtempSync(join(work, "biomancy-build-"));
  try {
    const outDir = join(tmp, "out");
    const generated = join(tmp, "tsconfig.json");
    writeFileSync(generated, JSON.stringify({
      files: [entry],
      include: [],
      exclude: [],
      // Do not extend the mutable input file after validating it. A concurrent
      // edit must not be able to introduce an output path into this build.
      compilerOptions: {
        ...generatedOptions,
        // This operation emits an owned artifact even when the input config is
        // also used for a noEmit development typecheck.
        rootDir: root, outDir, noEmit: false, noEmitOnError: true,
        incremental: false, declaration: true, declarationMap: false,
        emitDeclarationOnly: false, sourceMap: true,
        // Stable virtual names avoid temporary build paths in deployed maps.
        // Inline source keeps those maps useful without access to the snapshot.
        sourceRoot: "biomancy://source/", inlineSources: true,
      },
    }));
    const compilerInfo = compilerIdentity(compiler);
    assertSupportedTsrs(compilerInfo);
    const listInputs = () => {
      const origins = new Map<string, number>();
      const mark = (path: string, kind: 1 | 2 | 4) => origins.set(path, (origins.get(path) ?? 0) | kind);
      const output = runCompiler(compiler, ["-p", generated, "--listFilesOnly", "--pretty", "false"], root);
      const files = output.split(/\r?\n/).filter(Boolean).map((line) => {
        if (!isAbsolute(line) || !existsSync(line)) throw new Error(`Cannot resolve tsrs input: ${line}`);
        assertRegular(line);
        const real = realpathSync(line);
        if (!isWithin(root, real) && !isWithin(dirname(compiler), real)) {
          throw new Error(`External compiler input is unsupported: ${line}`);
        }
        if (isWithin(root, real) && relative(root, real).split(sep).includes("node_modules")) {
          throw new Error(`Package dependencies are not yet supported: ${line}`);
        }
        mark(real, 1);
        return real;
      });
      // Package metadata at any parent of a source file can affect ESM/module
      // resolution. Include it even when tsrs does not list it as a source.
      for (const input of [...files]) {
        if (!isWithin(root, input)) continue;
        for (let dir = dirname(input); isWithin(root, dir); dir = dirname(dir)) {
          const packageFile = join(dir, "package.json");
          if (existsSync(packageFile)) {
            assertRegular(packageFile);
            if (dir !== root) {
              try {
                if (JSON.parse(readFileSync(packageFile, "utf8")).type !== "module") throw new Error();
              } catch { throw new Error(`Nested package must declare type=module: ${packageFile}`); }
            }
            const real = realpathSync(packageFile);
            files.push(real);
            mark(real, 2);
          }
          if (dir === root) break;
        }
      }
      for (const name of ["tsconfig.json", "package.json", "bun.lock", "bun.lockb", "package-lock.json", "pnpm-lock.yaml", "yarn.lock"]) {
        const file = join(root, name);
        if (existsSync(file)) {
          assertRegular(file);
          const real = realpathSync(file);
          files.push(real);
          mark(real, 4);
        }
      }
      const inputs = [...new Set(files)].sort().map((path) => ({ path, sha256: digest(readFileSync(path)) }));
      const inputOriginMasks = inputs.map(({ path }): InputOriginMask => {
        const mask = origins.get(path);
        if (mask === undefined || !Number.isInteger(mask) || mask < 1 || mask > 7) throw new Error("Missing build input origin");
        return mask as InputOriginMask;
      });
      return { inputs, inputOriginMasks };
    };
    const before = listInputs(), { inputs, inputOriginMasks } = before;
    const configInput = inputs.find((input) => input.path === realpathSync(config));
    if (!configInput || configInput.sha256 !== digest(configBytes)) throw new Error("Build config changed before compilation; retry from a stable snapshot");
    runCompiler(compiler, ["-p", generated, "--pretty", "false"], root);
    const after = listInputs();
    if (JSON.stringify(inputs) !== JSON.stringify(after.inputs)) throw new Error("Build inputs changed during compilation; retry from a stable snapshot");
    if (JSON.stringify(inputOriginMasks) !== JSON.stringify(after.inputOriginMasks)) throw new Error("Build input origins changed during compilation; retry from a stable snapshot");
    if (JSON.stringify(compilerInfo) !== JSON.stringify(compilerIdentity(compiler))) throw new Error("Compiler changed during compilation");
    const { files, declarations } = emittedFiles(outDir);
    if (!(emittedEntry in files)) throw new Error(`tsrs did not emit entry: ${emittedEntry}`);
    // The adapter deploys this combined set; validate the exact host contract
    // now rather than publishing an artifact that the host will later reject.
    artifactId(emittedEntry, { ...files, ...declarations });
    validateClosure(files);
    const declarationEntry = relative(root, entry).split(sep).join("/").replace(/\.tsx?$/, ".d.ts");
    if (!Object.hasOwn(declarations, declarationEntry)) throw new Error(`tsrs did not emit entry declaration: ${declarationEntry}`);
    return { entry: emittedEntry, files, declarations, interfaceDigest: declarationDigest(emittedEntry, declarations),
      inputs, inputOriginMasks, compiler: compilerInfo, durationMs: performance.now() - started };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
