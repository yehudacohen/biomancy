import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { captureSnapshot } from '../src/snapshot.ts';
import { sourceCurrentness } from '../src/source-current.ts';

test('refuses an obsolete component capture before an effect', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'biomancy-current-source-'));
  const project = path.join(root, 'project'), destination = path.join(root, 'snapshots');
  await mkdir(path.join(project, 'src'), { recursive: true });
  await mkdir(destination);
  await writeFile(path.join(project, 'package.json'), '{"name":"source-current-fixture","type":"module"}\n');
  await writeFile(path.join(project, 'tsconfig.json'), '{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler","target":"ESNext","types":[]},"include":["src/**/*.ts"]}\n');
  await writeFile(path.join(project, 'src/a.ts'), "import {helper} from './helper.js'; export const a = helper;\n");
  await writeFile(path.join(project, 'src/b.ts'), 'export const b = 1;\n');
  const helper = path.join(project, 'src/helper.ts');
  await writeFile(helper, 'export const helper = 1;\n');
  const entries = { a: 'src/a.ts', b: 'src/b.ts' };
  const first = await captureSnapshot({ projectDir: project, destinationRoot: destination, entry: entries.a });
  // Force an edit between the sequential component captures.
  await writeFile(helper, 'export const helper = 2;\n');
  const second = await captureSnapshot({ projectDir: project, destinationRoot: destination, entry: entries.b });
  let effects = 0;
  const stale = sourceCurrentness({ projectDir: project, destinationRoot: destination, entries, captured: new Map([['a', first], ['b', second]]) });
  await expect((async () => { await stale(); effects++; })()).rejects.toThrow('Source changed');
  expect(effects).toBe(0);
  const freshA = await captureSnapshot({ projectDir: project, destinationRoot: destination, entry: entries.a });
  const freshB = await captureSnapshot({ projectDir: project, destinationRoot: destination, entry: entries.b });
  const fresh = sourceCurrentness({ projectDir: project, destinationRoot: destination, entries, captured: new Map([['a', freshA], ['b', freshB]]) });
  await fresh();
  await writeFile(helper, 'export const helper = 3;\n');
  await expect((async () => { await fresh(); effects++; })()).rejects.toThrow('Source changed');
  expect(effects).toBe(0);
});
