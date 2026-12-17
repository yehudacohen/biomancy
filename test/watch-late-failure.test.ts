// In-process gates and EventEmitters exercise the production aggregation helpers.
import { expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import type { FSWatcher } from 'node:fs';
import { createWatchFailureLatch } from '../src/runtime-launch.ts';
import { bindProjectWatcher, createFirstFailureCapture, createWatchRefreshQueue,
  finalizeEnvironmentFailures, reportSettledEnvironmentStop, settleRefreshBeforeClosing } from '../src/cli.ts';

class FakeWatcher extends EventEmitter { close() { this.emit('close'); } }
const watcher = (value: FakeWatcher) => value as unknown as FSWatcher;
function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

test('a watcher failure during final queue settlement is retained with or without an earlier setup failure', async () => {
  for (const runFailed of [true, false]) {
    const entered = gate(), release = gate(), fake = new FakeWatcher();
    const original = new Error('late watcher error'), setup = new Error('earlier setup error');
    const first = createFirstFailureCapture(), stop = { requested: false };
    let latch: ReturnType<typeof createWatchFailureLatch>;
    latch = createWatchFailureLatch(stop, () => {
      const failure = latch.first()!;
      if (!failure.alreadyStopping) first.remember(new Error('Filesystem watcher failed', { cause: failure.cause }));
    });
    const binding = bindProjectWatcher(latch.attach(watcher(fake)), latch);
    const queue = createWatchRefreshQueue(async () => { entered.release(); await release.promise; }, () => {});
    const active = queue.runNow();
    await entered.promise;
    const finishing = (async () => {
      await settleRefreshBeforeClosing(queue, [() => binding.close()]);
      return finalizeEnvironmentFailures({ runFailed, runFailure: setup, asynchronous: first.all(), secondary: [], cleanup: [] });
    })();
    fake.emit('error', original);
    release.release();
    await active;
    const result = await finishing;
    expect(result).toBeDefined();
    if (runFailed) {
      const aggregate = result!.error as AggregateError;
      expect(aggregate.cause).toBe(setup);
      expect(aggregate.errors[0]).toBe(setup);
      expect((aggregate.errors[1] as Error).cause).toBe(original);
    } else {
      expect((result!.error as Error).cause).toBe(original);
    }
  }
});

test('settled stop reporting preserves earlier cleanup failures if the completion logger throws', () => {
  const first = new Error('first cleanup failure'), second = new Error('second cleanup failure');
  const logger = new Error('completion logger failed');
  const failures: unknown[] = [first, second];
  let reports = 0, uncertain = false, result: unknown;
  try {
    reportSettledEnvironmentStop(() => { reports++; throw logger; }, failures, () => { uncertain = true; });
  } catch (error) { result = error; }
  expect(reports).toBe(1); expect(uncertain).toBe(true);
  expect(result).toBeInstanceOf(AggregateError);
  expect((result as AggregateError).cause).toBe(first);
  expect((result as AggregateError).errors).toEqual([first, second, logger]);
});
