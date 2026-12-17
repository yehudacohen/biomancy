import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { assertParserSelectionCurrent, captureParserSelection } from '../src/parser-resolution.ts';

test('logical package retargets, metadata changes and nearer packages fail before an effect', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'biomancy-parser-current-')));
  const source = path.join(root, 'src'), modules = path.join(root, 'node_modules'), cwd = path.join(root, 'build');
  await mkdir(source); await mkdir(modules); await mkdir(cwd);
  await writeFile(path.join(source, 'compiler.ts'), '// importer\n');
  const tsMeta = '{"name":"typescript","version":"5.9.3","main":"./lib/typescript.js"}\n';
  const acornMeta = '{"name":"acorn","version":"8.18.0","type":"module","exports":{".":"./dist/acorn.mjs"}}\n';
  for (const suffix of ['a', 'b']) {
    const ts = path.join(root, `typescript-${suffix}`), acorn = path.join(root, `acorn-${suffix}`);
    await mkdir(path.join(ts, 'lib'), { recursive: true }); await mkdir(path.join(acorn, 'dist'), { recursive: true });
    await writeFile(path.join(ts, 'package.json'), tsMeta);
    await writeFile(path.join(ts, 'lib/typescript.js'), 'module.exports={};\n');
    await writeFile(path.join(ts, 'lib/alternate.js'), 'module.exports={};\n');
    await writeFile(path.join(acorn, 'package.json'), acornMeta);
    await writeFile(path.join(acorn, 'dist/acorn.mjs'), 'export const parse=()=>{};\n');
    await writeFile(path.join(acorn, 'dist/alternate.mjs'), 'export const parse=()=>{};\n');
  }
  const tsLink = path.join(modules, 'typescript'), acornLink = path.join(modules, 'acorn');
  await symlink(path.join(root, 'typescript-a'), tsLink); await symlink(path.join(root, 'acorn-a'), acornLink);
  const selection = await captureParserSelection(source, { typescript: path.join(root, 'typescript-a/lib/typescript.js'), acorn: path.join(root, 'acorn-a/dist/acorn.mjs') });
  await assertParserSelectionCurrent(selection, source, [source, cwd]);
  let effects = 0;
  const denied = async () => { await assertParserSelectionCurrent(selection, source, [cwd]); effects++; };
  await writeFile(path.join(root, 'typescript-a/package.json'), tsMeta.replace('typescript.js', 'alternate.js'));
  await expect(denied()).rejects.toThrow('Parser package or resolution changed');
  await writeFile(path.join(root, 'typescript-a/package.json'), tsMeta);
  await writeFile(path.join(root, 'acorn-a/package.json'), acornMeta.replace('acorn.mjs', 'alternate.mjs'));
  await expect(denied()).rejects.toThrow('Parser package or resolution changed');
  await writeFile(path.join(root, 'acorn-a/package.json'), acornMeta);
  await unlink(tsLink); await symlink(path.join(root, 'typescript-b'), tsLink);
  await expect(denied()).rejects.toThrow('Parser package or resolution changed');
  await unlink(tsLink); await symlink(path.join(root, 'typescript-a'), tsLink);
  await unlink(acornLink); await symlink(path.join(root, 'acorn-b'), acornLink);
  await expect(denied()).rejects.toThrow('Parser package or resolution changed');
  await unlink(acornLink); await symlink(path.join(root, 'acorn-a'), acornLink);
  await mkdir(path.join(source, 'node_modules'));
  await expect(denied()).rejects.toThrow('Parser package or resolution changed');
  expect(effects).toBe(0);
});
