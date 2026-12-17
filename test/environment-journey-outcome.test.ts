import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

test('a failed dev child makes the direct runner fail and retain its evidence', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'biomancy-runner-outcome-'));
  const repo = path.join(root, 'repo'), program = path.join(root, 'alchemy.run.ts'), evidence = path.join(root, 'evidence.json');
  await mkdir(path.join(repo, 'src'), { recursive: true });
  await writeFile(path.join(repo, 'src/cli.ts'), 'process.exit(42);\n');
  await writeFile(program, 'export default null;\n');
  const token = 'synthetic-outcome-token';
  const host = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
    if (request.headers.get('authorization') !== `Bearer ${token}`) return Response.json({ error: 'unauthorized' }, { status: 401 });
    if (new URL(request.url).pathname === '/v1/status') return Response.json({ targetId: 'fixture', instanceId: 'instance', components: {} });
    return Response.json({ error: 'not installed' }, { status: 404 });
  } });
  try {
    const child = Bun.spawn([process.execPath, path.join(import.meta.dir, './journey/direct.ts'), '--repo', repo,
      '--program', program, '--target', `http://127.0.0.1:${host.port}`, '--target-id', 'fixture', '--evidence', evidence], {
      env: { ...process.env, BIOMANCY_UPDATE_TOKEN: token, BIOMANCY_JOURNEY_TIMEOUT_MS: '1000' }, stdout: 'pipe', stderr: 'pipe',
    });
    const [out, err, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(exit).toBe(1);
    expect(err).toBe('');
    const result = JSON.parse(await readFile(evidence, 'utf8'));
    expect(result.status).toBe('FAIL');
    expect(result.failure).toContain('dev exited 42');
    expect(result.devExitCode).toBe(42);
    expect(JSON.parse(out).status).toBe('FAIL');
  } finally { host.stop(true); }
}, 10000);
