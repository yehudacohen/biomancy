import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const implementation = resolve(import.meta.dir, "../src/compiler.ts");
const compiler = process.env.BIOMANCY_TSRS;

describe("real tsrs component build", () => {
  test("emits an identified JavaScript closure and reports a broken source", async () => {
    expect(existsSync(implementation)).toBe(true);
    if (!compiler || !existsSync(compiler)) throw new Error("SETUP: BIOMANCY_TSRS must name a real tsrs executable");
    const { buildComponent } = await import(implementation);
    const root = mkdtempSync(join(tmpdir(), "biomancy-build-test-"));
    try {
      mkdirSync(join(root, "source", "src"), { recursive: true });
      writeFileSync(join(root, "source", "package.json"), '{"name":"fixture","private":true,"type":"module"}\n');
      writeFileSync(join(root, "source", "tsconfig.json"), JSON.stringify({compilerOptions:{target:"ES2022",module:"ESNext",moduleResolution:"Bundler",strict:true}}));
      writeFileSync(join(root, "source", "src", "helper.ts"), 'export const message = () => "first";\n');
      writeFileSync(join(root, "source", "src", "entry.ts"), 'import { message } from "./helper.js";\nexport default () => message();\n');
      const opts = { projectDir: join(root, "source"), entry: "src/entry.ts", compilerPath: compiler, workDir: root };
      const built = await buildComponent(opts);
      expect(built.entry).toBe("src/entry.js");
      expect(Object.keys(built.files).sort()).toEqual(["src/entry.js", "src/entry.js.map", "src/helper.js", "src/helper.js.map"]);
      expect(Object.keys(built.declarations).sort()).toEqual(["src/entry.d.ts", "src/helper.d.ts"]);
      expect(built.interfaceDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
      expect(Buffer.from(built.files["src/entry.js"], "base64").toString()).toContain("./helper.js");
      expect(built.inputs.some((i: {path:string}) => i.path.endsWith("/src/helper.ts"))).toBe(true);
      expect(built.compiler.version).toContain("tsrs");
      expect(built.compiler.sha256).toMatch(/^[a-f0-9]{64}$/);
      const first = Buffer.from(built.files["src/helper.js"], "base64").toString();
      writeFileSync(join(root, "source", "src", "helper.ts"), 'export const message = () => "second";\n');
      const second = await buildComponent(opts);
      expect(Buffer.from(second.files["src/helper.js"], "base64").toString()).not.toBe(first);
      expect(second.interfaceDigest).toBe(built.interfaceDigest);
      writeFileSync(join(root, "source", "src", "helper.ts"), 'export const message = () => 42;\n');
      expect((await buildComponent(opts)).interfaceDigest).not.toBe(built.interfaceDigest);
      writeFileSync(join(root, "source", "src", "helper.ts"), "export const message = ( ;\n");
      await expect(buildComponent(opts)).rejects.toThrow();
      expect(readFileSync(join(root, "source", "src", "entry.ts"), "utf8")).toContain("./helper.js");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("build output survives a later compiler failure", () => {
    const cli = resolve(import.meta.dir, "../src/compile-cli.ts");
    expect(existsSync(cli)).toBe(true);
    if (!compiler || !existsSync(compiler)) throw new Error("SETUP: BIOMANCY_TSRS must name a real tsrs executable");
    const root = mkdtempSync(join(tmpdir(), "biomancy-persist-test-"));
    try {
      mkdirSync(join(root, "source", "src"), { recursive: true });
      mkdirSync(join(root, "output"));
      writeFileSync(join(root, "source", "package.json"), '{"private":true,"type":"module"}\n');
      writeFileSync(join(root, "source", "tsconfig.json"), '{"compilerOptions":{"target":"ES2022","module":"ESNext"}}');
      writeFileSync(join(root, "source", "src", "entry.ts"), 'export default () => "working";\n');
      const args = [cli, "--project", join(root, "source"), "--output-root", join(root, "output"), "--entry", "src/entry.ts", "--component", "example", "--compiler", compiler];
      const good = spawnSync(process.execPath, args, { encoding: "utf8" });
      expect(good.status).toBe(0);
      const manifest = join(root, "output", ".biomancy", "build", "example", "manifest.json");
      const previous = readFileSync(manifest, "utf8");
      expect(JSON.parse(previous).entry).toBe("src/entry.js");
      writeFileSync(join(root, "source", "src", "entry.ts"), "export default ( ;\n");
      const bad = spawnSync(process.execPath, args, { encoding: "utf8" });
      expect(bad.status).not.toBe(0);
      expect(readFileSync(manifest, "utf8")).toBe(previous);
      const invalid = [...args];
      invalid[invalid.indexOf("--component") + 1] = "_unsupported";
      const denied = spawnSync(process.execPath, invalid, { encoding: "utf8" });
      expect(denied.status).not.toBe(0);
      expect(denied.stderr).toContain("Invalid component identity");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("refuses unresolved or escaping modules but permits ordinary string literals", async () => {
    if (!compiler || !existsSync(compiler)) throw new Error("SETUP: BIOMANCY_TSRS must name a real tsrs executable");
    const { buildComponent } = await import(implementation);
    const root = mkdtempSync(join(tmpdir(), "biomancy-closure-test-"));
    try {
      mkdirSync(join(root, "src"));
      writeFileSync(join(root, "package.json"), '{"private":true,"type":"module"}\n');
      writeFileSync(join(root, "tsconfig.json"), '{"compilerOptions":{"target":"ES2022","module":"NodeNext","moduleResolution":"NodeNext"}}');
      const entry = join(root, "src", "entry.ts");
      const opts = { projectDir: root, entry: "src/entry.ts", compilerPath: compiler, workDir: root };
      writeFileSync(entry, 'export default () => "import(";\n');
      expect((await buildComponent(opts)).entry).toBe("src/entry.js");
      writeFileSync(entry, 'export default async (name: string) => import /* gap */ (name);\n');
      await expect(buildComponent(opts)).rejects.toThrow("Dynamic import");
      writeFileSync(entry, 'declare function require(name:string): unknown;\nconst loader = require;\nexport default async () => loader("node:fs");\n');
      await expect(buildComponent(opts)).rejects.toThrow("CommonJS reference");
      writeFileSync(join(root, "target.ts"), "export const value = 1;\n");
      writeFileSync(entry, '// @ts-ignore\nimport "../../target.js";\nimport "../target.js";\n');
      await expect(buildComponent(opts)).rejects.toThrow("escapes the artifact");
      writeFileSync(entry, '// @ts-ignore\nimport "./constructor";\n');
      await expect(buildComponent(opts)).rejects.toThrow("absent from the artifact");
      rmSync(join(root, "package.json"));
      await expect(buildComponent(opts)).rejects.toThrow("package.json with type=module");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("rejects a closure larger than the runtime host accepts", async () => {
    if (!compiler || !existsSync(compiler)) throw new Error("SETUP: BIOMANCY_TSRS must name a real tsrs executable");
    const { buildComponent } = await import(implementation);
    const root = mkdtempSync(join(tmpdir(), "biomancy-limit-test-"));
    try {
      mkdirSync(join(root, "src"));
      writeFileSync(join(root, "package.json"), '{"private":true,"type":"module"}\n');
      writeFileSync(join(root, "tsconfig.json"), '{"compilerOptions":{"target":"ES2022","module":"ESNext"}}');
      let imports = "";
      for (let i = 0; i < 64; i++) {
        writeFileSync(join(root, "src", `dependency${i}.ts`), `export const value = ${i};\n`);
        imports += `import "./dependency${i}.js";\n`;
      }
      writeFileSync(join(root, "src", "entry.ts"), imports);
      await expect(buildComponent({ projectDir: root, entry: "src/entry.ts", compilerPath: compiler, workDir: root })).rejects.toThrow("host file limit");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("source maps are stable across project and temporary paths", async () => {
    if (!compiler || !existsSync(compiler)) throw new Error("SETUP: BIOMANCY_TSRS must name a real tsrs executable");
    const { buildComponent } = await import(implementation);
    const root = mkdtempSync(join(tmpdir(), "biomancy-stable-map-"));
    try {
      const source = 'export default async () => "stable";\n';
      const projects = [join(root, "first"), join(root, "different", "second")];
      const workDirs = [join(root, "work"), join(root, "deeper", "work")];
      for (const project of projects) {
        mkdirSync(join(project, "src"), { recursive: true });
        writeFileSync(join(project, "package.json"), '{"private":true,"type":"module"}\n');
        writeFileSync(join(project, "tsconfig.json"), '{"compilerOptions":{"target":"ES2022","module":"ESNext"}}\n');
        writeFileSync(join(project, "src", "entry.ts"), source);
      }
      for (const work of workDirs) mkdirSync(work, { recursive: true });
      const build = (index: number) => buildComponent({ projectDir: projects[index], entry: "src/entry.ts", compilerPath: compiler, workDir: workDirs[index] });
      const first = await build(0);
      const second = await build(1);
      expect(second.files).toEqual(first.files);
      expect(second.declarations).toEqual(first.declarations);
      const map = JSON.parse(Buffer.from(first.files["src/entry.js.map"], "base64").toString());
      expect(map.sourceRoot).toBe("biomancy://source/");
      expect(map.sources).toEqual(["src/entry.ts"]);
      expect(map.sourcesContent).toEqual([source]);
      writeFileSync(join(projects[1], "src", "entry.ts"), 'export default async () => "changed";\n');
      expect((await build(1)).files).not.toEqual(first.files);
      for (const project of projects) {
        writeFileSync(join(project, "tsconfig.json"), '{"compilerOptions":{"target":"ES2022","module":"ESNext","mapRoot":"./maps"}}\n');
      }
      await expect(build(0)).rejects.toThrow("tsconfig mapRoot is not supported");
      await expect(build(1)).rejects.toThrow("tsconfig mapRoot is not supported");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("refuses inherited output paths without overwriting existing files", async () => {
    if (!compiler || !existsSync(compiler)) throw new Error("SETUP: BIOMANCY_TSRS must name a real tsrs executable");
    const { buildComponent } = await import(implementation);
    const root = mkdtempSync(join(tmpdir(), "biomancy-output-boundary-"));
    try {
      const project = join(root, "project"), outside = join(root, "outside");
      mkdirSync(join(project, "src"), { recursive: true });
      mkdirSync(join(outside, "src"), { recursive: true });
      writeFileSync(join(project, "package.json"), '{"private":true,"type":"module"}\n');
      writeFileSync(join(project, "src", "entry.ts"), 'export default async () => "working";\n');
      const declaration = join(outside, "src", "entry.d.ts"), bundle = join(outside, "bundle.js");
      writeFileSync(declaration, "existing declaration");
      writeFileSync(bundle, "existing bundle");
      const build = () => buildComponent({ projectDir: project, entry: "src/entry.ts", compilerPath: compiler, workDir: root });
      for (const option of [{ declarationDir: "../outside" }, { outFile: "../outside/bundle.js" }]) {
        writeFileSync(join(project, "tsconfig.json"), JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", ...option } }));
        await expect(build()).rejects.toThrow("Unsupported compiler option");
        expect(readFileSync(declaration, "utf8")).toBe("existing declaration");
        expect(readFileSync(bundle, "utf8")).toBe("existing bundle");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("refuses emitted paths the host cannot accept", async () => {
    if (!compiler || !existsSync(compiler)) throw new Error("SETUP: BIOMANCY_TSRS must name a real tsrs executable");
    const { buildComponent } = await import(implementation);
    const root = mkdtempSync(join(tmpdir(), "biomancy-artifact-path-"));
    try {
      const project = join(root, "project");
      mkdirSync(join(project, "src"), { recursive: true });
      writeFileSync(join(project, "package.json"), '{"private":true,"type":"module"}\n');
      writeFileSync(join(project, "tsconfig.json"), '{"compilerOptions":{"target":"ES2022","module":"ESNext"}}\n');
      const build = (entry: string) => buildComponent({ projectDir: project, entry, compilerPath: compiler, workDir: root });
      writeFileSync(join(project, "src", "bad:name.ts"), "export const value = 1;\n");
      await expect(build("src/bad:name.ts")).rejects.toThrow("Invalid artifact path");
      writeFileSync(join(project, "src", "entry.ts"), 'import { value } from "./bad:name.js";\nexport default async () => value;\n');
      await expect(build("src/entry.ts")).rejects.toThrow("Invalid artifact path");
      await expect(build(`src/${"a".repeat(1024)}.ts`)).rejects.toThrow("Invalid artifact path");
      await expect(build("src/bad\u0001name.ts")).rejects.toThrow("Invalid artifact path");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("parallel component builds safely create shared output parents", async () => {
    if (!compiler || !existsSync(compiler)) throw new Error("SETUP: BIOMANCY_TSRS must name a real tsrs executable");
    const root = mkdtempSync(join(tmpdir(), "biomancy-parallel-build-"));
    try {
      mkdirSync(join(root, "source", "src"), { recursive: true });
      mkdirSync(join(root, "output"));
      writeFileSync(join(root, "source", "package.json"), '{"private":true,"type":"module"}\n');
      writeFileSync(join(root, "source", "tsconfig.json"), '{"compilerOptions":{"target":"ES2022","module":"ESNext"}}');
      writeFileSync(join(root, "source", "src", "entry.ts"), "export default async () => 1;\n");
      const cli = resolve(import.meta.dir, "../src/compile-cli.ts");
      const start = (component: string) => Bun.spawn([process.execPath, cli, "--project", join(root, "source"),
        "--output-root", join(root, "output"), "--entry", "src/entry.ts", "--component", component, "--compiler", compiler],
        { stdout: "pipe", stderr: "pipe" });
      const children = [start("first"), start("second")];
      const results = await Promise.all(children.map(async (child) => ({
        exit: await child.exited, stderr: await new Response(child.stderr).text(),
      })));
      expect(results).toEqual([{ exit: 0, stderr: "" }, { exit: 0, stderr: "" }]);
      for (const name of ["first", "second"]) {
        const file = join(root, "output", ".biomancy", "build", name, "manifest.json");
        expect(JSON.parse(readFileSync(file, "utf8")).component).toBe(name);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("tracks exposed declarations while allowing a private helper literal edit", async () => {
    if (!compiler || !existsSync(compiler)) throw new Error("SETUP: BIOMANCY_TSRS must name a real tsrs executable");
    const { buildComponent } = await import(implementation);
    const root = mkdtempSync(join(tmpdir(), "biomancy-public-type-test-"));
    try {
      mkdirSync(join(root, "src"));
      writeFileSync(join(root, "package.json"), '{"private":true,"type":"module"}\n');
      writeFileSync(join(root, "tsconfig.json"), '{"compilerOptions":{"target":"ES2022","module":"ESNext","moduleResolution":"Bundler","strict":true}}');
      const opts = { projectDir: root, entry: "src/entry.ts", compilerPath: compiler, workDir: root };
      const helper = join(root, "src", "helper.ts");
      const entry = join(root, "src", "entry.ts");
      writeFileSync(helper, 'export const message = "old";\n');
      writeFileSync(entry, 'import { message } from "./helper.js";\nexport default async (): Promise<string> => message;\n');
      const old = await buildComponent(opts);
      writeFileSync(helper, 'export const message = "new";\n');
      const changed = await buildComponent(opts);
      expect(changed.declarations["src/helper.d.ts"]).not.toBe(old.declarations["src/helper.d.ts"]);
      expect(changed.interfaceDigest).toBe(old.interfaceDigest);
      writeFileSync(helper, 'export interface Payload { value: string }\n');
      writeFileSync(entry, 'import type { Payload } from "./helper.js";\nexport default async (input: Payload): Promise<Payload> => input;\n');
      const publicOld = await buildComponent(opts);
      writeFileSync(helper, 'export interface Payload { value: number }\n');
      const publicNew = await buildComponent(opts);
      expect(publicNew.declarations["src/entry.d.ts"]).toBe(publicOld.declarations["src/entry.d.ts"]);
      expect(publicNew.interfaceDigest).not.toBe(publicOld.interfaceDigest);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
