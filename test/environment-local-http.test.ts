import { describe, expect, test } from 'bun:test';
import path from 'node:path';
import { localRequest } from './journey/local-http.ts';

describe('literal-loopback HTTP transport', () => {
  test('Python journey transport refuses a redirect before forwarding a synthetic bearer token', async () => {
    let initialRequests = 0, redirectRequests = 0, receivedToken = '';
    const redirected = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
      redirectRequests++;
      receivedToken = request.headers.get('authorization') ?? '';
      return Response.json({ reached: 'redirect-target' });
    } });
    const initial = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() {
      initialRequests++;
      return Response.redirect(`http://127.0.0.1:${redirected.port}/capture`, 302);
    } });
    try {
      const script = `import json, os, urllib.error, urllib.request\nfrom local_http import DIRECT_OPENER\nr = urllib.request.Request(os.environ['TEST_TARGET'] + '/redirect', headers={'Authorization': 'Bearer synthetic-redirect-token'})\ntry:\n with DIRECT_OPENER.open(r, timeout=2) as response: print(json.dumps({'status':response.status}))\nexcept urllib.error.HTTPError as error:\n print(json.dumps({'status':error.code}))`;
      const child = Bun.spawn(['python3', '-c', script], {
        env: { ...process.env, PYTHONPATH: path.resolve(import.meta.dir, './journey/expansion'), TEST_TARGET: `http://127.0.0.1:${initial.port}` },
        stdout: 'pipe', stderr: 'pipe',
      });
      const [out, err, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      expect({ exit, err }).toEqual({ exit: 0, err: '' });
      expect(JSON.parse(out)).toEqual({ status: 302 });
      expect(initialRequests).toBe(1);
      expect(redirectRequests).toBe(0);
      expect(receivedToken).toBe('');
    } finally { initial.stop(true); redirected.stop(true); }
  });

  test('times out a partial response and terminates its owned request process', async () => {
    let requests = 0;
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() {
      requests++;
      return new Response(new ReadableStream({ start(controller) {
        controller.enqueue(new TextEncoder().encode('{"partial":'));
        // Deliberately never complete the body.
      } }), { headers: { 'content-type': 'application/json' } });
    } });
    const helper = path.resolve(import.meta.dir, './journey/local-http.ts');
    const script = `import {localRequest} from ${JSON.stringify(helper)};\ntry { await localRequest(new URL(process.env.TEST_TARGET), '/stall', 'GET', undefined, 'synthetic-token'); process.exitCode=2; } catch (error) { console.log('REJECTED', error.message); }`;
    const started = Date.now();
    const child = Bun.spawn([process.execPath, '-e', script], {
      env: { ...process.env, TEST_TARGET: `http://127.0.0.1:${server.port}` }, stdout: 'pipe', stderr: 'pipe',
    });
    const output = new Response(child.stdout).text();
    const errors = new Response(child.stderr).text();
    let timedOut = false;
    try {
      const exit = await Promise.race([child.exited, new Promise<null>((resolve) => setTimeout(() => resolve(null), 5000))]);
      if (exit === null) { timedOut = true; child.kill('SIGKILL'); await child.exited; }
      const [stdout, stderr] = await Promise.all([output, errors]);
      expect(requests).toBe(1);
      expect(timedOut).toBe(false);
      expect(exit).toBe(0);
      expect(stdout).toContain('REJECTED Local request timed out');
      expect(stderr).toBe('');
      expect(Date.now() - started).toBeGreaterThanOrEqual(2000);
      expect(Date.now() - started).toBeLessThan(5000);
    } finally {
      if (child.exitCode === null) { child.kill('SIGKILL'); await child.exited; }
      server.stop(true);
    }
  }, 8000);

  test('does not send a bearer token through ambient proxies', async () => {
    let targetRequests = 0;
    let receivedToken = '';
    let proxyRequests = 0;
    const target = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
      targetRequests++;
      receivedToken = request.headers.get('authorization') ?? '';
      return Response.json({ reached: 'target' });
    } });
    const proxy = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() {
      proxyRequests++;
      return Response.json({ reached: 'proxy' });
    } });
    try {
      const proxyUrl = `http://127.0.0.1:${proxy.port}`;
      const child = Bun.spawn([process.execPath, path.join(import.meta.dir, 'environment-local-http-client.ts')], {
        env: { ...process.env, HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, ALL_PROXY: proxyUrl,
          http_proxy: proxyUrl, https_proxy: proxyUrl, all_proxy: proxyUrl, NO_PROXY: '', no_proxy: '', NODE_USE_ENV_PROXY: '1',
          TEST_TARGET: `http://127.0.0.1:${target.port}`, TEST_TOKEN: 'synthetic-isolated-token' },
        stdout: 'pipe', stderr: 'pipe',
      });
      const [output, errors, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      expect({ exit, errors }).toEqual({ exit: 0, errors: '' });
      expect(JSON.parse(output)).toEqual({ status: 200, body: { reached: 'target' } });
      expect(targetRequests).toBe(1);
      expect(receivedToken).toBe('Bearer synthetic-isolated-token');
      expect(proxyRequests).toBe(0);
      // The expansion driver uses Python's explicit empty ProxyHandler. Check
      // that its independently implemented transport bypasses the same trap.
      const python = Bun.spawn(['python3', '-c', `import os, urllib.request\nopener = urllib.request.build_opener(urllib.request.ProxyHandler({}))\nrequest = urllib.request.Request(os.environ['TEST_TARGET'] + '/probe', headers={'Authorization': 'Bearer ' + os.environ['TEST_TOKEN']})\nprint(opener.open(request, timeout=2).read().decode())`], {
        env: { ...process.env, HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, ALL_PROXY: proxyUrl,
          http_proxy: proxyUrl, https_proxy: proxyUrl, all_proxy: proxyUrl, NO_PROXY: '', no_proxy: '',
          TEST_TARGET: `http://127.0.0.1:${target.port}`, TEST_TOKEN: 'synthetic-isolated-token' },
        stdout: 'pipe', stderr: 'pipe',
      });
      const [pyOutput, pyErrors, pyExit] = await Promise.all([new Response(python.stdout).text(), new Response(python.stderr).text(), python.exited]);
      expect({ pyExit, pyErrors }).toEqual({ pyExit: 0, pyErrors: '' });
      expect(JSON.parse(pyOutput)).toEqual({ reached: 'target' });
      expect(targetRequests).toBe(2);
      expect(receivedToken).toBe('Bearer synthetic-isolated-token');
      expect(proxyRequests).toBe(0);
      await expect(localRequest(new URL(`http://127.0.0.1:${target.port}`), `/\\127.0.0.1:${proxy.port}/escape`, 'GET', undefined, 'synthetic-isolated-token')).rejects.toThrow();
      expect(targetRequests).toBe(2);
      expect(proxyRequests).toBe(0);
    } finally { target.stop(true); proxy.stop(true); }
  });
});
