import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { localRequest } from './local-http.ts';
import { localTarget } from '../../src/local-target.ts';

// This is a direct-host intermediate journey, not an M1 acceptance test.
// The caller supplies a disposable, empty, independently launched host and an
// Alchemy program using the actual integrated CLI contract.
const args = process.argv.slice(2);
const fixture = path.join(import.meta.dir, 'fixture');
const token = process.env.BIOMANCY_UPDATE_TOKEN;

function required(name: string): string {
  const index = args.indexOf(name);
  const value = index >= 0 ? args[index + 1] : undefined;
  if (!value || value.startsWith('--')) throw new Error(`SETUP: pass ${name} <value>`);
  return value;
}
function assert(value: unknown, detail: string): asserts value {
  if (!value) throw new Error(detail);
}
function delay(ms: number) { return new Promise((resolve) => setTimeout(resolve, ms)); }
async function hash(file: string) { return createHash('sha256').update(await readFile(file)).digest('hex'); }
function redact(value: string) { return token ? value.replaceAll(token, '[redacted]') : value; }

type Component = { artifactId: string; runtimeId: string; activationCount: number; interfaceVersion: string };
type Status = { targetId: string; instanceId: string; components: Record<string, Component> };
type Result = { message: string; inventory: { sku: string; available: number } };

async function main() {
  const repo = path.resolve(required('--repo'));
  const program = path.resolve(required('--program'));
  const target = new URL(localTarget(required('--target')));
  const targetId = required('--target-id');
  const evidenceFile = path.resolve(required('--evidence'));
  const timeoutText = process.env.BIOMANCY_JOURNEY_TIMEOUT_MS ?? '30000';
  const timeout = Number(timeoutText);
  assert(Number.isInteger(timeout) && timeout >= 1000 && timeout <= 60000, 'SETUP: timeout must be 1000–60000 ms');
  assert(target.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(target.hostname), 'SETUP: only a disposable literal loopback HTTP target is allowed');
  assert(!target.username && !target.password && target.pathname === '/' && !target.search && !target.hash, 'SETUP: target must be a bare origin');
  assert(token && token.length >= 16, 'SETUP: BIOMANCY_UPDATE_TOKEN must contain at least 16 characters');
  const cli = path.join(repo, 'src/cli.ts');
  assert(existsSync(cli), `MISSING_PRODUCT_CAPABILITY: ${cli} does not exist`);
  assert(existsSync(program), `SETUP: integrated Alchemy program not found: ${program}`);

  const evidence: Record<string, unknown> = {
    status: 'FAIL',
    scope: 'direct-host-intermediate',
    limits: [
      'A separately launched loopback host is not the required Agent Substrate actor.',
      'An unchanged sibling activation count does not prove its build was skipped.',
      'The host instance identity alone is not independently captured operating-system process identity.',
      'Compiler identity, Alchemy actor/watch/state, failed-build diagnosis, retry, no-op, interface change, compiler invalidation and full J1 remain unverified.',
    ],
    targetId,
    target: target.origin,
    runtime: `bun ${Bun.version}`,
    fixtureSourceSha256: {
      catalog: await hash(path.join(fixture, 'src/catalog.ts')),
      greeting: await hash(path.join(fixture, 'src/greeting.ts')),
      inventory: await hash(path.join(fixture, 'src/inventory.ts')),
      alchemyProgram: await hash(program),
    },
  };
  let temporary: string | undefined;
  let child: ReturnType<typeof Bun.spawn> | undefined;
  let stdout = '';
  let stderr = '';
  const drains: Promise<void>[] = [];
  const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];
  const processEvents: Array<Record<string, any>> = [];

  async function drain(stream: ReadableStream<Uint8Array>, assign: (s: string) => void) {
    const reader = stream.getReader();
    readers.push(reader);
    const decoder = new TextDecoder();
    let tail = '';
    let lines = '';
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        const text = decoder.decode(part.value, { stream: true });
        tail = (tail + text).slice(-8000);
        lines += text;
        const split = lines.split('\n');
        lines = (split.pop() ?? '').slice(-16000);
        for (const line of split) try {
          const event = JSON.parse(line);
          if (event.type === 'biomancy-environment-start' || event.type === 'biomancy-environment-stop') processEvents.push(event);
        } catch { /* Other output is diagnostic text. */ }
        assign(tail);
      }
    } finally { reader.releaseLock(); }
  }

  async function request(route: string, method = 'GET', body?: unknown, bearer = token) {
    return localRequest(target, route, method, body, bearer!);
  }

  async function status(): Promise<Status> {
    const response = await request('/v1/status');
    assert(response.status === 200 && response.body && typeof response.body === 'object', `PRODUCT: status failed (${response.status})`);
    const current = response.body as Status;
    assert(current.targetId === targetId && typeof current.instanceId === 'string' && current.instanceId.length > 0 && current.components && typeof current.components === 'object', 'PRODUCT: invalid target, instance or components in status');
    return current;
  }

  async function invoke(component: string, sku: string): Promise<Result> {
    const response = await request(`/invoke/${encodeURIComponent(component)}`, 'POST', { input: { sku } });
    assert(response.status === 200 && response.body && typeof response.body === 'object', `PRODUCT: invocation failed (${response.status})`);
    const result = (response.body as { result: Result }).result;
    assert(result && typeof result === 'object', 'PRODUCT: invocation did not return a result');
    return result;
  }

  async function awaitResponse(message: string, sku: string): Promise<Result> {
    const deadline = Date.now() + timeout;
    let last = 'no response';
    while (Date.now() < deadline) {
      if (child?.exitCode !== null && child?.exitCode !== undefined) throw new Error(`PRODUCT: dev exited ${child.exitCode} before observing ${message}`);
      try {
        const value = await invoke('catalog', sku);
        if (value.message === message && value.inventory?.sku === sku && value.inventory?.available === 7) return value;
        last = `unexpected result ${JSON.stringify(value)}`;
      } catch (error) { last = error instanceof Error ? error.message : String(error); }
      await delay(150);
    }
    throw new Error(`PRODUCT: timed out waiting for ${message}: ${last}`);
  }

  try {
    const wrongToken = `wrong-${randomUUID()}`;
    const denied = await request('/v1/status', 'GET', undefined, wrongToken);
    assert(denied.status === 401, `PRODUCT: unauthorized management request returned ${denied.status}, expected 401`);
    const before = await status();
    assert(Object.keys(before.components).length === 0, 'SETUP: host is not empty; refusing to update a potentially shared target');
    temporary = await mkdtemp(path.join(tmpdir(), 'biomancy-direct-journey-'));
    const project = path.join(temporary, 'project');
    const stateDir = path.join(temporary, 'state');
    await cp(fixture, project, { recursive: true });
    // Copy rather than synthesize a speculative Alchemy API. This must be a
    // real stack declaring catalog and inventory source entries, supplied from
    // the integrated candidate after its public program interface is decided.
    await cp(program, path.join(project, 'alchemy.run.ts'));
    child = Bun.spawn([process.execPath, 'run', 'src/cli.ts', 'dev', '--project', project, '--target', target.origin, '--state-dir', stateDir, '--exclusive-target'], {
      cwd: repo,
      env: { ...process.env, BIOMANCY_UPDATE_TOKEN: token, BIOMANCY_TARGET_ID: targetId },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    evidence.devPid = child.pid;
    drains.push(drain(child.stdout, (s) => { stdout = s; }), drain(child.stderr, (s) => { stderr = s; }));
    const initial = await awaitResponse('hello from version one', 'A-1');
    await awaitResponse('hello from version one', 'B-2');
    const installed = await status();
    const catalogBefore = installed.components.catalog;
    const siblingBefore = installed.components.inventory;
    assert(installed.instanceId === before.instanceId, 'PRODUCT: host instance changed during initial apply');
    for (const [name, component] of Object.entries({ catalog: catalogBefore, inventory: siblingBefore })) {
      assert(component && typeof component.artifactId === 'string' && component.artifactId.length > 0 && typeof component.runtimeId === 'string' && component.runtimeId.length > 0 && Number.isInteger(component.activationCount) && component.interfaceVersion === 'biomancy.component/v1', `PRODUCT: incomplete ${name} identity`);
    }
    const helper = path.join(project, 'src/greeting.ts');
    const beforeHelper = await hash(helper);
    const saveStartedAt = Date.now();
    await writeFile(helper, "export function greeting(): string {\n  return 'hello from version two';\n}\n");
    const savedAt = Date.now();
    const observed = await awaitResponse('hello from version two', 'A-1');
    const observedAt = Date.now();
    const changed = await status();
    const catalogAfter = changed.components.catalog;
    const siblingAfter = changed.components.inventory;
    assert(changed.instanceId === installed.instanceId, 'PRODUCT: host instance changed during update');
    assert(catalogAfter && catalogAfter.artifactId !== catalogBefore.artifactId && catalogAfter.runtimeId !== catalogBefore.runtimeId && catalogAfter.activationCount === catalogBefore.activationCount + 1, 'PRODUCT: catalog identity/activation did not change exactly once');
    assert(siblingAfter && siblingAfter.artifactId === siblingBefore.artifactId && siblingAfter.runtimeId === siblingBefore.runtimeId && siblingAfter.activationCount === siblingBefore.activationCount && siblingAfter.interfaceVersion === siblingBefore.interfaceVersion, 'PRODUCT: unrelated sibling changed or was reactivated');
    evidence.status = 'PASS';
    evidence.initial = { result: initial, status: installed };
    evidence.update = {
      result: observed,
      status: changed,
      helperBeforeSha256: beforeHelper,
      helperAfterSha256: await hash(helper),
      saveStartedAt: new Date(saveStartedAt).toISOString(),
      savedAt: new Date(savedAt).toISOString(),
      observedAt: new Date(observedAt).toISOString(),
      elapsedMs: observedAt - savedAt,
    };
  } catch (error) {
    evidence.failure = redact(error instanceof Error ? error.message : String(error));
  } finally {
    const failCleanup = (message: string) => {
      evidence.status = 'FAIL';
      evidence.cleanupFailure = message;
    };
    let cleanExit = false;
    if (child) {
      if (child.exitCode === null) {
        child.kill('SIGTERM');
        cleanExit = await Promise.race([child.exited.then(() => true), delay(8000).then(() => false)]);
        if (!cleanExit) {
          // The CLI can own detached descendants. Killing only it is not proof
          // of their termination; retain the actor lock/state and fail closed.
          child.kill('SIGKILL');
          await Promise.race([child.exited, delay(3000)]);
          failCleanup('Environment did not settle on SIGTERM; detached build custody is unverified and state must be retained');
        }
      } else failCleanup('Environment exited before the runner requested cleanup');
    }
    const drained = await Promise.race([Promise.allSettled(drains).then(() => true), delay(2000).then(() => false)]);
    if (!drained) {
      failCleanup('Environment output remained open; detached process custody is unverified and state must be retained');
      for (const reader of readers) void reader.cancel().catch(() => {});
    }
    if (child) evidence.devExitCode = child.exitCode;
    if (child) evidence.devOutputTail = redact(`${stdout}\n${stderr}`).slice(-8000);
    if (child && cleanExit) {
      const start = processEvents.find((item) => item.type === 'biomancy-environment-start' && item.environmentPid === child!.pid);
      const stop = processEvents.find((item) => item.type === 'biomancy-environment-stop' && item.alchemyGroup === start?.alchemyGroup);
      let groupStopped = false;
      if (Number.isSafeInteger(start?.alchemyGroup) && start.alchemyGroup > 1) {
        try { process.kill(-start.alchemyGroup, 0); }
        catch (error) { groupStopped = (error as NodeJS.ErrnoException).code === 'ESRCH'; }
      }
      const lockRetained = !!temporary && existsSync(path.join(temporary, 'state/actor/.biomancy-dev.lock'));
      evidence.custody = { environmentExited: true, alchemyGroup: start?.alchemyGroup, alchemyGroupStopped: groupStopped,
        reportedGroupStopped: stop?.groupStopped === true, detachedBuilds: 'unverified', lockRetained };
      if (!groupStopped || stop?.groupStopped !== true || !lockRetained) {
        failCleanup('Owned process group or retained actor lock could not be verified; retain state');
      }
    }
    // Retain the owned actor state and immutable snapshots for custody and
    // evidence; cleanup occurs only after the caller verifies child termination.
    if (temporary) evidence.ownedTemporary = temporary;
    await writeFile(evidenceFile, `${JSON.stringify(evidence, null, 2)}\n`, { flag: 'wx' });
    console.log(JSON.stringify(evidence, null, 2));
  }
  if (evidence.status !== 'PASS') process.exitCode = 1;
}

try { await main(); }
catch (error) { console.error(redact(error instanceof Error ? error.message : String(error))); process.exitCode = 2; }
