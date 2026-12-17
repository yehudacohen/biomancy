import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isResource } from 'alchemy/Resource';
import { createProgramStack } from '../src/stack.ts';

test('the pinned Alchemy classifier treats the component-name pair as a resource', async () => {
  const modulePath = fileURLToPath(import.meta.resolve('alchemy/Resource'));
  const info = JSON.parse(await readFile(path.join(path.dirname(modulePath), '..', 'package.json'), 'utf8'));
  expect(info.version).toBe('2.0.0-beta.74');

  const build = { directory: 'builds/fixture', buildHash: '0'.repeat(64) };
  const summary = { entry: 'src/fixture.ts', snapshotId: 'sha256:' + 'a'.repeat(64), capturedFileCount: 3 };
  expect(isResource({ Type: build, FQN: build })).toBe(true);
  expect(isResource({ Type: summary, FQN: summary })).toBe(true);
  expect(isResource({ Type: build })).toBe(false);
  expect(isResource({ FQN: build })).toBe(false);
  expect(isResource({ type: build, fqn: build })).toBe(false);
});

test('the stack rejects the conflicting pair before environment or capture setup', async () => {
  await expect(createProgramStack({
    name: 'fixture',
    programRevision: 'v1',
    components: { Type: 'src/type.ts', FQN: 'src/fqn.ts', other: 'src/other.ts' },
  })).rejects.toThrow('Component names Type and FQN cannot be used together');
});

test('the stack refuses an inherited transport mode before opening a target', async () => {
  const previous = process.env.BIOMANCY_HOST_TRANSPORT;
  process.env.BIOMANCY_HOST_TRANSPORT = 'parent-ipc-v1';
  try {
    await expect(createProgramStack({ name: 'fixture', programRevision: 'v1', components: { one: 'src/one.ts' } }))
      .rejects.toThrow('Unknown host transport selection');
  } finally {
    if (previous === undefined) delete process.env.BIOMANCY_HOST_TRANSPORT;
    else process.env.BIOMANCY_HOST_TRANSPORT = previous;
  }
});
