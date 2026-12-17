import { expect, test } from 'bun:test';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import * as Effect from 'effect/Effect';
import { hashDirectory } from 'alchemy/Command/Memo';
import { PlatformServices } from 'alchemy/Util/PlatformServices';
import { declarationDigest } from '../src/compiler.ts';
import { createDirectAdapter } from '../src/direct-adapter.ts';

// A real local HTTP listener tests cancellation; it is not a Substrate actor.
test('direct request bounds stalled headers, stalled bodies and oversized bodies', async () => {
  const resolvedUndici = fileURLToPath(import.meta.resolve('undici/index.js'));
  const undiciPackage = JSON.parse(await readFile(join(dirname(resolvedUndici), 'package.json'), 'utf8'));
  expect(undiciPackage.version).toBe('7.29.0');
  const root = await mkdtemp(join(tmpdir(), 'biomancy-transport-timeout-'));
  const out = join(root, 'out');
  await mkdir(out);
  const b64 = (s: string) => Buffer.from(s).toString('base64');
  const declarations = { 'index.d.ts': b64('export default function run(): Promise<number>;') };
  await writeFile(join(out, 'manifest.json'), JSON.stringify({ schema: 'biomancy.build/v1', component: 'a',
    entry: 'index.js', files: { 'index.js': b64('export default async()=>1;') }, declarations,
    interfaceDigest: declarationDigest('index.js', declarations) }));
  const buildHash = await Effect.runPromise(hashDirectory({ cwd: out, memo: { exclude: [], lockfile: false } })
    .pipe(Effect.provide(PlatformServices)));
  const props = { targetId: 'fixture', programRevision: 'one', components: { a: { directory: 'out', buildHash } } };
  let mode = '', requests = 0, correctAuthorization = true;
  const listener = createServer((request, response) => {
    requests++;
    correctAuthorization &&= request.headers.authorization === 'Bearer synthetic-test-token';
    if (mode === 'stalled-headers') return;
    if (mode === 'oversized-length') {
      response.writeHead(200, { 'content-length': String(1024 * 1024 + 1) });
      response.flushHeaders();
      response.write('{');
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.flushHeaders();
    const bytes = mode === 'oversized-stream' ? new Uint8Array(1024 * 1024 + 1).fill(32) : new Uint8Array([123]);
    response.write(bytes);
  });
  await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve));
  const address = listener.address();
  if (!address || typeof address === 'string') throw new Error('Local listener has no port');
  try {
    const adapter = createDirectAdapter({ endpoint: `http://127.0.0.1:${address.port}`,
      token: 'synthetic-test-token', projectDir: root, timeoutMs: 150 });
    const prior = { targetId: 'fixture', instanceId: 'inst-1', components: {} };
    for (mode of ['stalled-headers', 'stalled-body', 'oversized-length', 'oversized-stream']) {
      const started = Date.now();
      let message = '';
      try { await adapter.isCurrent(props, prior); }
      catch (error) { message = error instanceof Error ? error.message : String(error); }
      expect(message).toMatch(mode === 'oversized-length' ? /response is too large/i : /timed out|too large/i);
      expect(Date.now() - started).toBeLessThan(2000);
    }
    expect(requests).toBe(4);
    expect(correctAuthorization).toBe(true);
  } finally {
    listener.closeAllConnections();
    await new Promise<void>(resolve => listener.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
}, 10000);
