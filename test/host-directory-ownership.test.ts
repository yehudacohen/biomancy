import { afterAll, expect, mock, spyOn, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const originalCrypto = { ...await import('node:crypto') };
const repeatedId = '00000000-0000-4000-8000-000000000000';
mock.module('node:crypto', () => ({ ...originalCrypto, randomUUID: () => repeatedId }));
const { artifactId, startHost } = await import('../src/runtime/host.ts');
afterAll(async () => {
  await mock.module('node:crypto', () => originalCrypto);
  expect((await import('node:crypto')).randomUUID).toBe(originalCrypto.randomUUID);
});

function fakeListener() {
  let handler!: (request: Request) => Promise<Response>;
  const serve = spyOn(Bun, 'serve').mockImplementation(((options: { fetch: typeof handler }) => {
    handler = options.fetch;
    return { port: 12345, stop: async () => {} };
  }) as typeof Bun.serve);
  return { serve, fetch: (request: Request) => handler(request) };
}
const options = (dataDir: string) => ({ targetId: 'test-actor', token: 'synthetic-token-1234', dataDir });
async function settle(host: Awaited<ReturnType<typeof startHost>>) {
  const report = await host.stop();
  if (!report.trackedWorkSettled) await host.whenSettled();
}

test('refuses an existing boot directory before opening a listener and preserves its contents', async () => {
  const root = await mkdtemp(join(tmpdir(), 'biomancy-boot-collision-'));
  const boot = join(root, `boot-${repeatedId}`);
  const fake = fakeListener();
  try {
    await mkdir(boot);
    await writeFile(join(boot, 'marker'), 'retained');
    await expect(startHost(options(root))).rejects.toMatchObject({ code: 'EEXIST' });
    expect(fake.serve).not.toHaveBeenCalled();
    expect(await readFile(join(boot, 'marker'), 'utf8')).toBe('retained');
  } finally {
    fake.serve.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

test('refuses a boot-directory symlink without touching its target', async () => {
  const root = await mkdtemp(join(tmpdir(), 'biomancy-boot-symlink-'));
  const target = join(root, 'target');
  const fake = fakeListener();
  try {
    await mkdir(target);
    await writeFile(join(target, 'marker'), 'retained');
    await symlink(target, join(root, `boot-${repeatedId}`));
    await expect(startHost(options(root))).rejects.toMatchObject({ code: 'EEXIST' });
    expect(fake.serve).not.toHaveBeenCalled();
    expect(await readFile(join(target, 'marker'), 'utf8')).toBe('retained');
  } finally {
    fake.serve.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

test('creates a missing data directory and admits only one concurrent repeated boot ID', async () => {
  const root = await mkdtemp(join(tmpdir(), 'biomancy-boot-exclusive-'));
  const data = join(root, 'nested', 'data');
  const fake = fakeListener();
  let host: Awaited<ReturnType<typeof startHost>> | undefined;
  try {
    const results = await Promise.allSettled([startHost(options(data)), startHost(options(data))]);
    const successes = results.filter((result) => result.status === 'fulfilled');
    const failures = results.filter((result) => result.status === 'rejected');
    expect(successes).toHaveLength(1);
    expect(failures).toHaveLength(1);
    expect((failures[0] as PromiseRejectedResult).reason).toMatchObject({ code: 'EEXIST' });
    host = (successes[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof startHost>>>).value;
    expect((await stat(join(data, `boot-${repeatedId}`))).isDirectory()).toBe(true);
    expect(fake.serve).toHaveBeenCalledTimes(1);
  } finally {
    if (host) await settle(host);
    fake.serve.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

test('a colliding staging directory is not reused, moved or cleaned', async () => {
  const root = await mkdtemp(join(tmpdir(), 'biomancy-stage-collision-'));
  const fake = fakeListener();
  let host: Awaited<ReturnType<typeof startHost>> | undefined;
  try {
    host = await startHost(options(root));
    const stage = join(root, `boot-${repeatedId}`, 'worker', `stage-${repeatedId}`);
    await mkdir(stage, { recursive: true });
    await writeFile(join(stage, 'marker'), 'retained');
    await writeFile(join(stage, 'entry.js'), 'prior-file');
    const files = { 'entry.js': Buffer.from('export default async () => 1').toString('base64') };
    const body = { targetId: 'test-actor', instanceId: host.instanceId, component: 'worker',
      artifactId: artifactId('entry.js', files), entry: 'entry.js', files };
    const response = await fake.fetch(new Request('http://localhost/v1/prepare', { method: 'POST',
      headers: { authorization: 'Bearer synthetic-token-1234', 'content-type': 'application/json' },
      body: JSON.stringify(body) }));
    expect(response.status).toBe(500);
    expect(await readFile(join(stage, 'marker'), 'utf8')).toBe('retained');
    expect(await readFile(join(stage, 'entry.js'), 'utf8')).toBe('prior-file');
  } finally {
    if (host) await settle(host);
    fake.serve.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

test('a fresh staging directory still prepares an artifact', async () => {
  const root = await mkdtemp(join(tmpdir(), 'biomancy-stage-fresh-'));
  const fake = fakeListener();
  let host: Awaited<ReturnType<typeof startHost>> | undefined;
  try {
    host = await startHost(options(root));
    const files = { 'entry.js': Buffer.from('export default async () => 1').toString('base64') };
    const digest = artifactId('entry.js', files);
    const body = { targetId: 'test-actor', instanceId: host.instanceId, component: 'worker',
      artifactId: digest, entry: 'entry.js', files };
    const response = await fake.fetch(new Request('http://localhost/v1/prepare', { method: 'POST',
      headers: { authorization: 'Bearer synthetic-token-1234', 'content-type': 'application/json' },
      body: JSON.stringify(body) }));
    expect(response.status).toBe(200);
    expect((await response.json()).prepared).toBe(true);
    expect(await readFile(join(root, `boot-${repeatedId}`, 'worker', digest.slice('sha256:'.length), 'entry.js'), 'utf8'))
      .toBe('export default async () => 1');
  } finally {
    if (host) await settle(host);
    fake.serve.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});
