import { expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startHost } from '../src/runtime/host.ts';

async function command(args: string[], cwd: string): Promise<{ code: number; out: string; err: string }> {
  const process = Bun.spawn(args, { cwd, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([
    new Response(process.stdout).text(), new Response(process.stderr).text(), process.exited,
  ]);
  return { code, out, err };
}

test('mTLS requires a trusted client and retains the request guard and management token', async () => {
  const root = await mkdtemp(join(tmpdir(), 'biomancy-mtls-'));
  let host: Awaited<ReturnType<typeof startHost>> | undefined;
  try {
    const openssl = async (...args: string[]) => {
      const result = await command(['openssl', ...args], root);
      if (result.code !== 0) throw new Error(`Synthetic certificate setup failed: ${result.err}`);
    };
    await writeFile(join(root, 'server.ext'), 'subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n');
    await writeFile(join(root, 'client.ext'), 'extendedKeyUsage=clientAuth\n');
    await openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.crt',
      '-days', '1', '-subj', '/CN=biomancy-test-ca');
    await openssl('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'server.key', '-out', 'server.csr',
      '-subj', '/CN=biomancy-test-server');
    await openssl('x509', '-req', '-in', 'server.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-set_serial', '1',
      '-out', 'server.crt', '-days', '1', '-extfile', 'server.ext');
    await openssl('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'client.key', '-out', 'client.csr',
      '-subj', '/CN=biomancy-test-client');
    await openssl('x509', '-req', '-in', 'client.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-set_serial', '2',
      '-out', 'client.crt', '-days', '1', '-extfile', 'client.ext');
    await openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'bad.key', '-out', 'bad.crt',
      '-days', '1', '-subj', '/CN=untrusted-client');
    const validChain = await command(['/usr/bin/openssl', 'verify', '-purpose', 'sslclient', '-CAfile', 'ca.crt', 'client.crt'], root);
    const invalidChain = await command(['/usr/bin/openssl', 'verify', '-purpose', 'sslclient', '-CAfile', 'ca.crt', 'bad.crt'], root);
    expect(validChain.code).toBe(0);
    expect(invalidChain.code).not.toBe(0);
    const [cert, key, ca] = await Promise.all(['server.crt', 'server.key', 'ca.crt']
      .map((name) => readFile(join(root, name))));
    let changed = false;
    host = await startHost({ targetId: 'actor-fixture', token: 'synthetic-token-1234', dataDir: root,
      hostname: '127.0.0.1', port: 0, tls: { cert, key, ca },
      beforeRequest: async () => { if (changed) throw new Error('private guard detail'); } });
    expect(host.url.startsWith('https://')).toBe(true);
    const request = (certificate: 'valid' | 'bad' | 'none', token = 'synthetic-token-1234') => {
      const pair = certificate === 'none' ? [] : ['--cert', `${certificate === 'valid' ? 'client' : 'bad'}.crt`,
        '--key', `${certificate === 'valid' ? 'client' : 'bad'}.key`];
      return command(['/usr/bin/curl', '--silent', '--show-error', '--max-time', '5', '--noproxy', '*',
        '--cacert', 'ca.crt', ...pair, '--header', `Authorization: Bearer ${token}`,
        '--write-out', '\nHTTP_STATUS:%{http_code}', host!.url + '/v1/status'], root);
    };
    const absent = await request('none');
    console.log(JSON.stringify({ fixture: 'missing-client-cert', exit: absent.code,
      httpStatus: /HTTP_STATUS:(\d{3})$/.exec(absent.out)?.[1] ?? 'missing' }));
    expect(absent.code).not.toBe(0);
    expect(absent.out.endsWith('HTTP_STATUS:000')).toBe(true);
    const untrusted = await request('bad');
    console.log(JSON.stringify({ fixture: 'untrusted-client-cert', exit: untrusted.code,
      httpStatus: /HTTP_STATUS:(\d{3})$/.exec(untrusted.out)?.[1] ?? 'missing' }));
    expect(untrusted.code).not.toBe(0);
    expect(untrusted.out.endsWith('HTTP_STATUS:000')).toBe(true);
    const denied = await request('valid', 'wrong-token');
    expect(denied.code).toBe(0);
    expect(denied.out.endsWith('HTTP_STATUS:401')).toBe(true);
    const allowed = await request('valid');
    expect(allowed.code).toBe(0);
    expect(allowed.out).toContain('"targetId":"actor-fixture"');
    expect(allowed.out.endsWith('HTTP_STATUS:200')).toBe(true);
    changed = true;
    const guarded = await request('valid');
    expect(guarded.code).toBe(0);
    expect(guarded.out.endsWith('HTTP_STATUS:503')).toBe(true);
    expect(guarded.out).not.toContain('private guard detail');
  } finally {
    if (host) {
      const report = await host.stop();
      if (!report.trackedWorkSettled) await host.whenSettled();
    }
    await rm(root, { recursive: true, force: true });
  }
}, 30000);

test('the default loopback listener remains HTTP and incomplete TLS is rejected', async () => {
  const root = await mkdtemp(join(tmpdir(), 'biomancy-http-'));
  let host: Awaited<ReturnType<typeof startHost>> | undefined;
  try {
    await expect(startHost({ targetId: 'http-fixture', token: 'synthetic-token-1234', dataDir: root,
      tls: { cert: '', key: 'key', ca: 'ca' } })).rejects.toThrow('Explicit mTLS certificate');
    host = await startHost({ targetId: 'http-fixture', token: 'synthetic-token-1234', dataDir: root });
    expect(host.url.startsWith('http://127.0.0.1:')).toBe(true);
    const response = await fetch(host.url + '/v1/status', { headers: { authorization: 'Bearer synthetic-token-1234' } });
    expect(response.status).toBe(200);
    expect((await response.json()).targetId).toBe('http-fixture');
  } finally {
    if (host) {
      const report = await host.stop();
      if (!report.trackedWorkSettled) await host.whenSettled();
    }
    await rm(root, { recursive: true, force: true });
  }
}, 10000);
