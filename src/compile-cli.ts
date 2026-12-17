import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { buildComponent, serializeBuildManifest } from "./compiler.ts";

function args(argv: string[]): Record<string, string> {
  const result: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i], value = argv[i + 1];
    if (!key?.startsWith("--") || !value || value.startsWith("--") || result[key]) throw new Error("Invalid build arguments");
    result[key] = value;
  }
  const required = ["--project", "--output-root", "--entry", "--component", "--compiler"];
  if (Object.keys(result).some((key) => !required.includes(key)) || required.some((key) => !result[key])) {
    throw new Error("Usage: compile-cli --project SNAPSHOT --output-root WORKSPACE --entry RELATIVE.ts[x] --component ID --compiler TSRS");
  }
  return result;
}

function ownedDir(parent: string, name: string): string {
  const path = join(parent, name);
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    // Independent component builds may create their shared parents in parallel.
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Build path is not a real directory: ${path}`);
  return path;
}

async function main() {
  const opt = args(process.argv.slice(2));
  const project = realpathSync(opt["--project"]);
  const outputRoot = realpathSync(opt["--output-root"]);
  const outputRelative = relative(project, outputRoot);
  if (!outputRelative || (!isAbsolute(outputRelative) && outputRelative !== ".." && !outputRelative.startsWith(`..${sep}`))) {
    throw new Error("Build outputs must be outside the source snapshot");
  }
  const component = opt["--component"];
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(component)) throw new Error("Invalid component identity");
  const outDir = ownedDir(ownedDir(ownedDir(outputRoot, ".biomancy"), "build"), component);
  const existing = readdirSync(outDir);
  if (existing.includes(".write.lock")) {
    let owner = "unknown";
    try {
      const data = JSON.parse(readFileSync(join(outDir, ".write.lock"), "utf8"));
      if (Number.isInteger(data.pid)) owner = `pid ${data.pid}, started ${data.startedAt}`;
    } catch {}
    throw new Error(`Build output is locked by ${owner}; verify the writer and its children have terminated before recovering the lock`);
  }
  if (existing.some((name) => name !== "manifest.json")) throw new Error("Build output contains unknown files");
  const manifestPath = join(outDir, "manifest.json");
  if (existsSync(manifestPath)) {
    if (!lstatSync(manifestPath).isFile()) throw new Error("Build manifest is not a regular file");
    const existingManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (existingManifest.schema !== "biomancy.build/v1" || existingManifest.component !== component) {
      throw new Error("Refusing to overwrite an unowned build output");
    }
  }
  const lockPath = join(outDir, ".write.lock");
  const lock = openSync(lockPath, "wx", 0o600);
  let temporary: string | undefined;
  try {
    writeFileSync(lock, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), component }) + "\n");
    const built = await buildComponent({
      projectDir: project, entry: opt["--entry"], compilerPath: opt["--compiler"], workDir: tmpdir(),
    });
    const manifest = { schema: "biomancy.build/v1", component, entry: built.entry, files: built.files,
      declarations: built.declarations, interfaceDigest: built.interfaceDigest, inputs: built.inputs,
      inputOriginMasks: built.inputOriginMasks, compiler: built.compiler };
    const serialized = serializeBuildManifest(manifest);
    temporary = join(outDir, `.manifest-${crypto.randomUUID()}.tmp`);
    writeFileSync(temporary, serialized, { mode: 0o600, flag: "wx" });
    renameSync(temporary, manifestPath);
    temporary = undefined;
    console.log(JSON.stringify({ component, output: manifestPath, durationMs: built.durationMs, compiler: built.compiler }));
  } finally {
    if (temporary && existsSync(temporary)) unlinkSync(temporary);
    closeSync(lock);
    unlinkSync(lockPath);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
