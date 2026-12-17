// Private synthetic source and package files; no resolver child, compiler or package execution.
import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { captureStackSources } from '../src/stack.ts';
import { UnsupportedScopedPackageImport, captureSnapshot } from '../src/snapshot.ts';
import { capturePackageGraphInput } from '../src/capture-package-graph-input.ts';
import { planWorkspacePackages } from '../src/workspace-package-planner.ts';

const rootPackage = '@example/semantic-contracts';
const entry = 'packages/kernel/src/pointer.ts';
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const source = `import { value } from '${rootPackage}'; export default value;\n`;
async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'biomancy-static-package-reference-'));
  const projectDir = path.join(root, 'project'), destinationRoot = path.join(root, 'snapshots');
  await mkdir(path.join(projectDir, 'packages/kernel/src'), { recursive:true });
  await mkdir(path.join(projectDir, 'packages/contracts/dist'), { recursive:true });
  await mkdir(destinationRoot);
  await writeFile(path.join(projectDir, 'package.json'), '{"type":"module"}');
  await writeFile(path.join(projectDir, 'tsconfig.json'), JSON.stringify({compilerOptions:{
    module:'ESNext',moduleResolution:'Bundler',types:[],
  }}));
  await writeFile(path.join(projectDir, 'packages/kernel/package.json'), '{"type":"module"}');
  await writeFile(path.join(projectDir, entry), source);
  await writeFile(path.join(projectDir, 'packages/contracts/package.json'), JSON.stringify({
    name:rootPackage, version:'0.1.0', type:'module',
    exports:{'.':{types:'./dist/index.d.ts',import:'./dist/index.js'}},
  }));
  await writeFile(path.join(projectDir, 'packages/contracts/dist/index.js'), 'throw new Error("must not execute"); export const value = 1;');
  await writeFile(path.join(projectDir, 'packages/contracts/dist/index.d.ts'), 'export declare const value: number;');
  const inventoryJson = JSON.stringify({root:rootPackage,packages:[{directory:'packages/contracts',files:'discover-dist'}]});
  return { root, projectDir, destinationRoot, inventoryJson };
}
async function clean(root: string) {
  async function writable(dir: string): Promise<void> {
    await chmod(dir, 0o700);
    for (const child of await readdir(dir, {withFileTypes:true})) {
      if (child.isDirectory()) await writable(path.join(dir,child.name));
    }
  }
  await writable(root); await rm(root,{recursive:true,force:true});
}
async function reference(f: Awaited<ReturnType<typeof fixture>>) {
  try { await captureStackSources(f.projectDir, f.destinationRoot, {kernel:entry}, true); }
  catch (error) {
    expect(error).toBeInstanceOf(UnsupportedScopedPackageImport);
    return error as UnsupportedScopedPackageImport;
  }
  throw new Error('Expected a fail-closed unsupported package reference');
}

test('stack capture supplies the real static importer pin to selected package capture and planner', async () => {
  const f = await fixture();
  try {
    const error = await reference(f);
    expect(error.message).toContain('Unsupported external or non-JavaScript import');
    expect(error.rootPackage).toBe(rootPackage);
    expect(error.rootImporter).toEqual({path:entry,sha256:hash(source)});
    expect(Object.isFrozen(error.rootImporter)).toBe(true);
    expect(await readdir(f.destinationRoot)).toEqual([]);
    const result = capturePackageGraphInput({projectDir:f.projectDir,inventoryJson:f.inventoryJson,rootReference:error.rootImporter});
    expect(result.staticRootReference).toEqual({format:'biomancy.static-root-reference/v1',
      specifier:rootPackage,importer:error.rootImporter});
    expect(result.files.find((item) => item.path === entry)?.sha256).toBe(error.rootImporter.sha256);
    expect(result.files).toHaveLength(4);
    const graph = JSON.parse(result.graphJson);
    const plan = planWorkspacePackages(graph.packages.map((pkg: {packageJson:string;files:Record<string,string>}) =>
      ({packageJson:pkg.packageJson,files:pkg.files})), [error.rootPackage]);
    expect(plan.roots[0].packageName).toBe(rootPackage);
    expect(plan.roots[0].modules.map((item) => item.kind).sort()).toEqual(['declaration','runtime']);
    expect(capturePackageGraphInput({projectDir:f.projectDir,inventoryJson:f.inventoryJson,rootReference:error.rootImporter}).digest)
      .toBe(result.digest);
  } finally { await clean(f.root); }
});

test('unopted package captures retain their expected shape and stable digest', async () => {
  const f = await fixture();
  try {
    const request = {projectDir:f.projectDir,inventoryJson:f.inventoryJson};
    const result = capturePackageGraphInput(request);
    expect(Object.keys(result).sort()).toEqual(['digest','files','format','graphJson','namespaceDigest','projectDir','rootPackage']);
    expect(result.files).toHaveLength(3);
    expect(result.staticRootReference).toBeUndefined();
    expect(capturePackageGraphInput(request)).toEqual(result);
  } finally { await clean(f.root); }
});

test('a changed but still matching importer changes the captured identity', async () => {
  const f = await fixture();
  try {
    const error = await reference(f);
    const request = {projectDir:f.projectDir,inventoryJson:f.inventoryJson,rootReference:error.rootImporter};
    const before = capturePackageGraphInput(request);
    const changed = source + 'export const other = 1;\n';
    await writeFile(path.join(f.projectDir,entry),changed);
    const after = capturePackageGraphInput({...request,rootReference:{path:entry,sha256:hash(changed)}});
    expect(after.graphJson).toBe(before.graphJson);
    expect(after.digest).not.toBe(before.digest);
    expect(after.staticRootReference?.importer.sha256).toBe(hash(changed));
  } finally { await clean(f.root); }
});

test('the caller-selected inventory root may differ from the first unsupported root', async () => {
  const f = await fixture();
  try {
    const other = '@example/other';
    const two = `import '${rootPackage}'; import '${other}'; export default 1;`;
    await writeFile(path.join(f.projectDir,entry),two);
    const error = await reference(f);
    expect(error.rootPackage).toBe(rootPackage);
    await writeFile(path.join(f.projectDir,'packages/contracts/package.json'),JSON.stringify({
      name:other, version:'0.1.0', type:'module',
      exports:{'.':{types:'./dist/index.d.ts',import:'./dist/index.js'}},
    }));
    const inventoryJson = JSON.stringify({root:other,packages:[{directory:'packages/contracts',files:'discover-dist'}]});
    const result = capturePackageGraphInput({projectDir:f.projectDir,inventoryJson,rootReference:error.rootImporter});
    expect(result.staticRootReference?.specifier).toBe(other);
    expect(result.staticRootReference?.importer.sha256).toBe(hash(two));
    const graph = JSON.parse(result.graphJson);
    expect(planWorkspacePackages(graph.packages, [other]).roots[0].packageName).toBe(other);
  } finally { await clean(f.root); }
});

test('the sampled importer must remain pinned and contain a parsed static reference', async () => {
  const f = await fixture();
  try {
    const error = await reference(f), file = path.join(f.projectDir,entry);
    const request = {projectDir:f.projectDir,inventoryJson:f.inventoryJson,rootReference:error.rootImporter};
    await writeFile(file, `const text = '${rootPackage}'; export default text;`);
    expect(() => capturePackageGraphInput(request)).toThrow('Static root importer differs from its pin');
    for (const text of [
      `const text = '${rootPackage}'; export default text;`,
      `export default () => import('${rootPackage}');`,
      `// import '${rootPackage}'\nexport default 1;`,
      `import '${rootPackage}/subpath'; export default 1;`,
    ]) {
      await writeFile(file,text);
      expect(() => capturePackageGraphInput({...request,rootReference:{path:entry,sha256:hash(text)}}))
        .toThrow('no supported static source reference');
    }
    for (const text of [`export type T = import('${rootPackage}').Value;`,
      `import type { Value } from '${rootPackage}'; export type { Value };`,
      `export { value } from '${rootPackage}';`]) {
      await writeFile(file,text);
      expect(capturePackageGraphInput({...request,rootReference:{path:entry,sha256:hash(text)}})
        .staticRootReference?.specifier).toBe(rootPackage);
    }
  } finally { await clean(f.root); }
});

test('the importer pin is checked before selected package contents are read', async () => {
  const f = await fixture();
  try {
    const error = await reference(f);
    await writeFile(path.join(f.projectDir,'packages/contracts/package.json'),'sk-'+'x'.repeat(20));
    await writeFile(path.join(f.projectDir,entry),'export default 1;');
    expect(() => capturePackageGraphInput({projectDir:f.projectDir,inventoryJson:f.inventoryJson,rootReference:error.rootImporter}))
      .toThrow('Static root importer differs from its pin');
  } finally { await clean(f.root); }
});

test('a colliding importer and an overfull inventory fail before content reads', async () => {
  const f = await fixture();
  try {
    const collision = 'packages/contracts/dist/source.ts';
    const collisionSource = `import '${rootPackage}';`;
    await writeFile(path.join(f.projectDir,collision),collisionSource);
    const request = {projectDir:f.projectDir,inventoryJson:f.inventoryJson,
      rootReference:{path:collision,sha256:hash(collisionSource)}};
    expect(() => capturePackageGraphInput(request)).toThrow('Duplicate graph input path');
    const files = Array.from({length:127},(_,i) => `dist/file${i}.js`);
    const full = JSON.stringify({root:rootPackage,packages:[{directory:'packages/contracts',files}]});
    expect(() => capturePackageGraphInput({...request,inventoryJson:full,rootReference:{path:entry,sha256:hash(source)}}))
      .toThrow('Graph input file limit exceeded');
  } finally { await clean(f.root); }
});

test('reference values are copied once and unsupported inputs are refused', async () => {
  const f = await fixture();
  try {
    const error = await reference(f);
    let pinReads=0, pathReads=0, hashReads=0;
    const pin = {get path() { pathReads++; return entry; }, get sha256() { hashReads++; return hash(source); }};
    const request = {projectDir:f.projectDir,inventoryJson:f.inventoryJson,get rootReference() { pinReads++; return pin; }};
    expect(capturePackageGraphInput(request).staticRootReference?.importer).toEqual(error.rootImporter);
    expect([pinReads,pathReads,hashReads]).toEqual([1,1,1]);
    for (const pin of [{path:'../escape.ts',sha256:hash(source)}, {path:'src/password.ts',sha256:hash(source)},
      {path:entry,sha256:'bad'}, {path:'src/types.d.ts',sha256:hash(source)}]) {
      expect(() => capturePackageGraphInput({projectDir:f.projectDir,inventoryJson:f.inventoryJson,rootReference:pin})).toThrow();
    }
    const tooLarge = 'x'.repeat(2 * 1024 * 1024 + 1);
    await writeFile(path.join(f.projectDir,entry),tooLarge);
    expect(() => capturePackageGraphInput({projectDir:f.projectDir,inventoryJson:f.inventoryJson,
      rootReference:{path:entry,sha256:hash(tooLarge)}})).toThrow('capture byte limit');
  } finally { await clean(f.root); }
});

test('a configured exact source alias still follows the existing lowering path', async () => {
  const f = await fixture();
  try {
    await mkdir(path.join(f.projectDir,'src'));
    await writeFile(path.join(f.projectDir,'src/entry.ts'),source);
    await writeFile(path.join(f.projectDir,'src/helper.ts'),'export const value = 1;');
    await writeFile(path.join(f.projectDir,'tsconfig.json'),JSON.stringify({compilerOptions:{
      module:'ESNext',moduleResolution:'Bundler',types:[],paths:{[rootPackage]:['./src/helper.ts']},
    }}));
    const snapshot = await captureSnapshot({projectDir:f.projectDir,destinationRoot:f.destinationRoot,entry:'src/entry.ts'});
    expect(snapshot.files.some((item) => item.path === 'src/helper.ts')).toBe(true);
    expect(snapshot.files.some((item) => item.path === '.biomancy/original-source/src/entry.ts')).toBe(true);
  } finally { await clean(f.root); }
});

test('a same-byte importer replacement between scans is refused', async () => {
  const f = await fixture();
  try {
    const error = await reference(f), file = path.join(f.projectDir,entry);
    expect(() => capturePackageGraphInput({projectDir:f.projectDir,inventoryJson:f.inventoryJson,rootReference:error.rootImporter},
      {afterFirstScan:() => {
        renameSync(file,path.join(f.projectDir,'packages/kernel/src/saved.ts'));
        writeFileSync(file,source);
      }})).toThrow('changed during capture');
  } finally { await clean(f.root); }
});

test('unsupported subpaths and unscoped names keep the generic refusal', async () => {
  const f = await fixture();
  try {
    for (const specifier of ['@example/semantic-contracts/subpath','arktype','node:fs']) {
      await writeFile(path.join(f.projectDir,entry),`import '${specifier}'; export default 1;`);
      try { await captureSnapshot({...f,entry,allowWorkspaceSource:true}); throw new Error('Expected rejection'); }
      catch (error) {
        expect(error).not.toBeInstanceOf(UnsupportedScopedPackageImport);
        expect((error as Error).message).toMatch(/Unsupported/);
      }
    }
  } finally { await clean(f.root); }
});

test('only compatible bounded importer spellings carry the structured reference', async () => {
  const f = await fixture();
  try {
    await mkdir(path.join(f.projectDir,'src'));
    for (const [name,structured] of [['ordinary.ts',true],['with space.ts',false],['é.ts',false]] as const) {
      const selected = `src/${name}`;
      await writeFile(path.join(f.projectDir,selected),source);
      try { await captureSnapshot({projectDir:f.projectDir,destinationRoot:f.destinationRoot,entry:selected});
        throw new Error('Expected rejection');
      } catch (error) {
        expect(error instanceof UnsupportedScopedPackageImport).toBe(structured);
        expect((error as Error).message).toMatch(/Unsupported/);
      }
    }
  } finally { await clean(f.root); }
});

test('an alternate-case spelling retains a generic error when canonical spelling differs', async () => {
  const f = await fixture();
  try {
    await mkdir(path.join(f.projectDir,'src'));
    await writeFile(path.join(f.projectDir,'src/entry.ts'),source);
    const alias = path.join(f.projectDir,'src/ENTRY.ts');
    const recognized = await lstat(alias).then(async () => (await realpath(alias)) !== alias,
      (error:NodeJS.ErrnoException) => error.code === 'ENOENT' ? false : Promise.reject(error));
    console.log(JSON.stringify({control:'alternate-case-path',recognized}));
    if (!recognized) return;
    try { await captureSnapshot({projectDir:f.projectDir,destinationRoot:f.destinationRoot,entry:'src/ENTRY.ts'});
      throw new Error('Expected rejection');
    } catch (error) {
      expect(error).not.toBeInstanceOf(UnsupportedScopedPackageImport);
      expect((error as Error).message).toMatch(/Unsupported external/);
      expect((error as Error).cause).toBeInstanceOf(UnsupportedScopedPackageImport);
      const original = (error as Error).cause as UnsupportedScopedPackageImport;
      expect(() => capturePackageGraphInput({projectDir:f.projectDir,inventoryJson:f.inventoryJson,
        rootReference:original.rootImporter})).toThrow('Package input path must be canonical');
    }
  } finally { await clean(f.root); }
});

test('an earlier component snapshot may exist when a later component refuses a package', async () => {
  const f = await fixture();
  try {
    await mkdir(path.join(f.projectDir,'src'));
    await writeFile(path.join(f.projectDir,'src/first.ts'),'export default 1;');
    await expect(captureStackSources(f.projectDir,f.destinationRoot,{alpha:'src/first.ts',omega:entry},true))
      .rejects.toBeInstanceOf(UnsupportedScopedPackageImport);
    const names = await readdir(f.destinationRoot);
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(/^snapshot-[a-f0-9]{64}$/);
  } finally { await clean(f.root); }
});
