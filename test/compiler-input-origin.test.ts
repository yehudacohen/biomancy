import { afterEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildComponent, MAX_BUILD_MANIFEST_BYTES, serializeBuildManifest, SUPPORTED_TSRS_BANNER } from '../src/compiler.ts';

const owned = new Set<string>();
const hash = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');
afterEach(() => { for (const dir of owned) rmSync(dir, { recursive: true, force: true }); owned.clear(); });

function fixture(includePackageInput: boolean, changeOrigin = false, stableRootListed = false) {
  const temp = realpathSync(mkdtempSync(path.join(realpathSync(tmpdir()), 'biomancy-fake-tsrs-'))); owned.add(temp);
  const project = path.join(temp, 'project'), tool = path.join(temp, 'fake-tool');
  mkdirSync(path.join(project, 'src'), { recursive: true });
  mkdirSync(path.join(project, 'packages/example/src'), { recursive: true });
  mkdirSync(path.join(project, 'node_modules/fake-package'), { recursive: true });
  mkdirSync(tool);
  const entry = path.join(project, 'src/entry.ts'), nested = path.join(project, 'packages/example/src/index.ts');
  const packageInput = path.join(project, 'node_modules/fake-package/index.d.ts');
  const compiler = path.join(tool, 'fake-tsrs'), script = path.join(tool, 'fake-tsrs-script.js');
  const library = path.join(tool, 'lib.es2020.d.ts'), marker = path.join(temp, 'fake-emit-ran');
  const counter = path.join(temp, 'fake-list-count'), rootPackage = path.join(project, 'package.json');
  writeFileSync(path.join(project, 'package.json'), '{"name":"synthetic","type":"module"}\n');
  writeFileSync(path.join(project, 'tsconfig.json'), '{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler","types":[]}}\n');
  writeFileSync(path.join(project, 'packages/example/package.json'), '{"name":"synthetic-nested","type":"module"}\n');
  writeFileSync(entry, 'export default async () => 1;\n');
  writeFileSync(nested, 'export type Example = string;\n');
  writeFileSync(packageInput, 'export type Fake = string;\n');
  writeFileSync(library, '/* synthetic library; no compiler reads this */\n');
  const listed = [entry, nested, library, ...(includePackageInput ? [packageInput] : [])];
  const source = [
    "import * as fs from 'node:fs';", "import path from 'node:path';",
    `const listed = ${JSON.stringify(listed)}, banner = ${JSON.stringify(SUPPORTED_TSRS_BANNER)};`,
    `const marker = ${JSON.stringify(marker)}, counter = ${JSON.stringify(counter)}, rootPackage = ${JSON.stringify(rootPackage)};`,
    `const changeOrigin = ${changeOrigin}, stableRootListed = ${stableRootListed};`,
    'const args = process.argv.slice(2);',
    'if (args.length === 1 && args[0] === "--version") console.log(banner);',
    'else if (args.includes("--listFilesOnly")) {',
    '  const count = fs.existsSync(counter) ? Number(fs.readFileSync(counter, "utf8")) + 1 : 1;',
    '  fs.writeFileSync(counter, String(count));',
    '  const selected = [...listed, ...(stableRootListed || (changeOrigin && count === 1) ? [rootPackage] : [])];',
    '  console.log(selected.join("\\n"));',
    '} else {',
    '  const cfg = JSON.parse(fs.readFileSync(args[args.indexOf("-p") + 1], "utf8"));',
    '  const out = path.join(cfg.compilerOptions.outDir, "src");',
    '  fs.mkdirSync(out, { recursive: true });',
    '  fs.writeFileSync(marker, "fake emit");',
    '  fs.writeFileSync(path.join(out, "entry.js"), "export default async () => 1;\\n");',
    '  fs.writeFileSync(path.join(out, "entry.d.ts"), "export default function run(): Promise<number>;\\n");',
    '}',
  ].join('\n') + '\n';
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  writeFileSync(script, source, { mode: 0o600 });
  writeFileSync(compiler, `#!/bin/sh\nexec ${quote(process.execPath)} --no-install --no-env-file --config=/dev/null ${quote(script)} "$@"\n`, { mode: 0o700 });
  chmodSync(compiler, 0o700);
  return { temp, project, compiler, listed, packageInput, marker, rootPackage,
    nestedMetadata: path.join(project, 'packages/example/package.json') };
}

function maskFor(built: Awaited<ReturnType<typeof buildComponent>>, file: string) {
  const index = built.inputs.findIndex((item) => item.path === file);
  if (index < 0) throw new Error('Synthetic input is missing');
  return built.inputOriginMasks[index];
}

test('staged consumer refuses a raw fake-compiler node_modules line before fake emit', async () => {
  const f = fixture(true);
  await expect(buildComponent({ projectDir: f.project, entry: 'src/entry.ts', compilerPath: f.compiler, workDir: f.temp }))
    .rejects.toThrow('Package dependencies are not yet supported');
  expect(existsSync(f.marker)).toBe(false);
});

test('staged consumer appends nested package metadata absent from the raw fake list', async () => {
  const f = fixture(false);
  const built = await buildComponent({ projectDir: f.project, entry: 'src/entry.ts', compilerPath: f.compiler, workDir: f.temp });
  expect(f.listed).not.toContain(f.nestedMetadata);
  expect(built.inputs).toContainEqual({ path: f.nestedMetadata, sha256: hash(f.nestedMetadata) });
  expect(maskFor(built, f.nestedMetadata)).toBe(2);
  expect(maskFor(built, f.rootPackage)).toBe(6);
  expect(built.inputOriginMasks).toHaveLength(built.inputs.length);
  expect(existsSync(f.marker)).toBe(true);
  expect(built.compiler.version).toBe(SUPPORTED_TSRS_BANNER);
});

test('detects changed compiler-listed origin even when the combined input hashes are unchanged', async () => {
  const current = fixture(false, true);
  await expect(buildComponent({ projectDir: current.project, entry: 'src/entry.ts', compilerPath: current.compiler, workDir: current.temp }))
    .rejects.toThrow('Build input origins changed during compilation');
  expect(existsSync(current.marker)).toBe(true);
});

test('records a path that is both compiler-listed and independently added as metadata', async () => {
  const f = fixture(false, false, true);
  const built = await buildComponent({ projectDir: f.project, entry: 'src/entry.ts', compilerPath: f.compiler, workDir: f.temp });
  expect(maskFor(built, f.rootPackage)).toBe(7);
  expect(built.inputs.filter((item) => item.path === f.rootPackage)).toHaveLength(1);
  expect(built.inputOriginMasks).toHaveLength(built.inputs.length);
});

test('the staged compile command records input origins in its synthetic build manifest', () => {
  const f = fixture(false), cli = path.resolve(import.meta.dir, '../src/compile-cli.ts');
  const run = spawnSync(process.execPath, ['--no-install', '--no-env-file', '--config=/dev/null', cli,
    '--project', f.project, '--output-root', f.temp, '--entry', 'src/entry.ts', '--component', 'example', '--compiler', f.compiler],
  { cwd: f.temp, encoding: 'utf8', timeout: 30000, maxBuffer: 2 * 1024 * 1024,
    env: { PATH: '/usr/bin:/bin', TMPDIR: f.temp, LANG: 'C', TZ: 'UTC', BUN_TELEMETRY_DISABLED: '1' } });
  expect(run.error).toBeUndefined(); expect(run.status).toBe(0);
  const manifest = JSON.parse(readFileSync(path.join(f.temp, '.biomancy/build/example/manifest.json'), 'utf8'));
  expect(manifest.schema).toBe('biomancy.build/v1');
  expect(manifest.inputs).toContainEqual({ path: f.nestedMetadata, sha256: hash(f.nestedMetadata) });
  const index = manifest.inputs.findIndex((item: { path: string }) => item.path === f.nestedMetadata);
  expect(index).toBeGreaterThanOrEqual(0);
  expect(manifest.inputOriginMasks[index]).toBe(2);
  expect(manifest.inputOriginMasks).toHaveLength(manifest.inputs.length);
});

test('serializes exactly at the adapter byte limit and refuses a byte beyond it', () => {
  const overhead = Buffer.byteLength(serializeBuildManifest({ text: '' }), 'utf8');
  const exact = { text: 'x'.repeat(MAX_BUILD_MANIFEST_BYTES - overhead) };
  expect(Buffer.byteLength(serializeBuildManifest(exact), 'utf8')).toBe(MAX_BUILD_MANIFEST_BYTES);
  expect(() => serializeBuildManifest({ text: exact.text + 'x' })).toThrow('Build manifest exceeds adapter size limit');
  expect(Buffer.byteLength(serializeBuildManifest({ text: 'é' }), 'utf8')).toBe(Buffer.byteLength('{"text":"é"}\n', 'utf8'));
});
