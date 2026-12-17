// In-memory synthetic failure graphs only; no real watcher, lock or actor.
import { expect, test } from 'bun:test';
import { CommandCustodyCleanupError } from '../src/custody-parent.ts';
import { CommandCustodyUnsettledError, FailureClassificationUncertainError, classifyCaughtEnvironmentFailure,
  reportCliFailure, reportWatchRefreshFailure } from '../src/cli.ts';

test('opaque error prototypes retain classification uncertainty without running traps', () => {
  let traps = 0;
  const opaque = new Proxy(Error.prototype, {
    getPrototypeOf() { traps++; return Object.prototype; },
    getOwnPropertyDescriptor(target, key) { traps++; return Reflect.getOwnPropertyDescriptor(target, key); },
  });
  const error = new CommandCustodyCleanupError(new Error('private synthetic cause'), []);
  Object.setPrototypeOf(error, opaque);
  const secondary: unknown[] = [];
  expect(classifyCaughtEnvironmentFailure(error, false, false, secondary)).toBe(true);
  expect(secondary).toHaveLength(2);
  expect(secondary[0]).toBeInstanceOf(CommandCustodyUnsettledError);
  expect(secondary[1]).toBeInstanceOf(FailureClassificationUncertainError);
  expect(traps).toBe(0);
  let uncertain = 0, signalled: unknown;
  reportWatchRefreshFailure(error, { stopping:() => true, uncertain:() => { uncertain++; },
    signal:(value) => { signalled = value; }, secondary:() => {} });
  expect(uncertain).toBe(1); expect(signalled).toBe(error); expect(traps).toBe(0);
});

test('an opaque prototype reports unknown while retaining a readable custody cause', () => {
  let traps = 0, getters = 0;
  const opaque = new Proxy(Error.prototype, {
    getPrototypeOf() { traps++; return Object.prototype; },
    getOwnPropertyDescriptor(target, key) { traps++; return Reflect.getOwnPropertyDescriptor(target, key); },
  });
  const marker = new CommandCustodyUnsettledError(undefined, false);
  const error = new Error('private synthetic message', { cause:marker });
  Object.setPrototypeOf(error, opaque);
  const lines: string[] = [];
  const result = reportCliFailure(error, (line) => { lines.push(line); });
  expect(result.error).toBe(error);
  expect(result.custodyReport).toBe('local-call-returned');
  expect(result.discoveryReport).toBe('unknown-local-call-returned');
  expect(lines.some((line) => line.includes('biomancy-command-custody-unsettled'))).toBe(true);
  expect(lines.some((line) => line.includes('biomancy-lifecycle-details-unknown'))).toBe(true);
  expect(lines.join('\n')).not.toContain('private');
  expect(traps).toBe(0);

  const accessor = new Error();
  Object.defineProperty(accessor, 'message', { get() { getters++; return 'private getter'; } });
  const output: string[] = [];
  expect(reportCliFailure(accessor, (line) => { output.push(line); }).discoveryReport).toBe('unknown-local-call-returned');
  expect(getters).toBe(0);
  expect(output.join('\n')).not.toContain('private');
  const ordinary: string[] = [];
  expect(reportCliFailure(new Error('uninspectable failure'), (line) => { ordinary.push(line); }).discoveryReport).toBe('not-needed');
  expect(ordinary).toEqual(['uninspectable failure']);
  const empty: string[] = [];
  expect(reportCliFailure(new Error(), (line) => { empty.push(line); }).discoveryReport).toBe('not-needed');
  expect(empty).toEqual(['']);
});

test('native errors without the local Error prototype retain uncertainty and readable causes', () => {
  const { runInNewContext } = require('node:vm') as typeof import('node:vm');
  const { types } = require('node:util') as typeof import('node:util');
  for (const value of [new Error('private stripped'), runInNewContext('new Error("private foreign")') as Error]) {
    if (value instanceof Error) Object.setPrototypeOf(value, null);
    expect(types.isNativeError(value)).toBe(true);
    expect(value instanceof Error).toBe(false);
    const marker = new CommandCustodyUnsettledError(undefined, false);
    Object.defineProperty(value, 'cause', { value:marker });
    const output: string[] = [];
    const report = reportCliFailure(value, (line) => { output.push(line); });
    expect(report.custodyReport).toBe('local-call-returned');
    expect(report.discoveryReport).toBe('unknown-local-call-returned');
    expect(output.join('\n')).not.toContain('private');
    const secondary: unknown[] = [];
    expect(classifyCaughtEnvironmentFailure(value, false, false, secondary)).toBe(true);
    expect(secondary[0]).toBeInstanceOf(FailureClassificationUncertainError);
  }
  const cleanup = new CommandCustodyCleanupError(new Error('private'), []);
  Object.setPrototypeOf(cleanup, null);
  const secondary: unknown[] = [];
  expect(classifyCaughtEnvironmentFailure(cleanup, false, false, secondary)).toBe(true);
  expect(secondary[0]).toBeInstanceOf(CommandCustodyUnsettledError);
  expect(secondary[1]).toBeInstanceOf(FailureClassificationUncertainError);
});

test('genuine lifecycle markers survive replacement with the local Error prototype', () => {
  const { WatcherAcquisitionUncertainError } = require('../src/runtime-launch.ts') as typeof import('../src/runtime-launch.ts');
  const cleanup = new CommandCustodyCleanupError(new Error('private'), []);
  Object.setPrototypeOf(cleanup, Error.prototype);
  const secondary: unknown[] = [];
  expect(classifyCaughtEnvironmentFailure(cleanup, false, false, secondary)).toBe(true);
  expect(secondary[0]).toBeInstanceOf(CommandCustodyUnsettledError);
  expect(reportCliFailure(cleanup, () => {}).discoveryReport).toBe('unknown-local-call-returned');

  const custody = new CommandCustodyUnsettledError(undefined, false);
  Object.setPrototypeOf(custody, Error.prototype);
  expect(reportCliFailure(custody, () => {}).custodyReport).toBe('local-call-returned');
  const watcher = new WatcherAcquisitionUncertainError(new Error('private'), 'factory', []);
  Object.setPrototypeOf(watcher, Error.prototype);
  expect(classifyCaughtEnvironmentFailure(watcher, false, false, [])).toBe(true);
  expect(reportCliFailure(watcher, () => {}).watcherReport).toBe('local-call-returned');
  const uncertain = new FailureClassificationUncertainError();
  Object.setPrototypeOf(uncertain, Error.prototype);
  expect(reportCliFailure(uncertain, () => {}).discoveryReport).toBe('unknown-local-call-returned');
  for (const value of [custody, uncertain]) {
    const secondary: unknown[] = [];
    expect(classifyCaughtEnvironmentFailure(value, false, false, secondary)).toBe(true);
    expect(secondary[0]).toBeInstanceOf(FailureClassificationUncertainError);
  }
  for (const value of [cleanup, custody, watcher, uncertain]) {
    let calls = 0, signalled: unknown;
    reportWatchRefreshFailure(value, { stopping:() => true, uncertain:() => { calls++; },
      signal:(error) => { signalled = error; }, secondary:() => {} });
    expect(calls).toBe(1);
    expect(signalled).toBe(value);
  }
});

test('only an intact genuine intentional refresh stop may be suppressed', () => {
  const { assertProjectWatchCoverage } = require('../src/cli.ts') as typeof import('../src/cli.ts');
  const { createWatchFailureLatch } = require('../src/runtime-launch.ts') as typeof import('../src/runtime-launch.ts');
  const stop = { requested:true }, latch = createWatchFailureLatch(stop, () => {});
  let intentional: unknown;
  try { assertProjectWatchCoverage(undefined, latch, stop, true); } catch (error) { intentional = error; }
  expect(intentional).toBeInstanceOf(Error);
  const forged = Object.create(Object.getPrototypeOf(intentional)) as object;
  let uncertain = 0, signalled: unknown;
  const actions = { stopping:() => true, uncertain:() => { uncertain++; }, signal:(error:unknown) => { signalled = error; }, secondary:() => {} };
  reportWatchRefreshFailure(forged, actions);
  expect(uncertain).toBe(1); expect(signalled).toBe(forged);
  expect(reportCliFailure(forged, () => {}).discoveryReport).toBe('unknown-local-call-returned');
  expect(classifyCaughtEnvironmentFailure(forged, false, false, [])).toBe(true);
  uncertain = 0; signalled = undefined;
  Object.setPrototypeOf(intentional as object, Error.prototype);
  reportWatchRefreshFailure(intentional, actions);
  expect(uncertain).toBe(1); expect(signalled).toBe(intentional);
  expect(reportCliFailure(intentional, () => {}).discoveryReport).toBe('unknown-local-call-returned');
  expect(classifyCaughtEnvironmentFailure(intentional, false, false, [])).toBe(true);
});

test('a reparented AggregateError still exposes safe children and refuses opaque arrays', () => {
  const custody = new CommandCustodyUnsettledError(undefined, false);
  const outer = new AggregateError([custody], 'private aggregate');
  Object.setPrototypeOf(outer, Error.prototype);
  expect(outer instanceof AggregateError).toBe(false);
  const lines: string[] = [], result = reportCliFailure(outer, (line) => { lines.push(line); });
  expect(result.custodyReport).toBe('local-call-returned');
  expect(lines.join('\n')).not.toContain('private');
  let traps = 0;
  const hidden = new Proxy([custody], { getOwnPropertyDescriptor(target, key) {
    traps++; return Reflect.getOwnPropertyDescriptor(target, key);
  } });
  Object.defineProperty(outer, 'errors', { value:hidden });
  expect(reportCliFailure(outer, () => {}).discoveryReport).toBe('unknown-local-call-returned');
  expect(traps).toBe(0);
  let getters = 0;
  Object.defineProperty(outer, 'errors', { configurable:true, get() { getters++; return [custody]; } });
  expect(reportCliFailure(outer, () => {}).discoveryReport).toBe('unknown-local-call-returned');
  expect(getters).toBe(0);
});

test('wrapped lifecycle markers retain custody and safe object causes remain discoverable', () => {
  const cleanup = new CommandCustodyCleanupError(new Error('private'), []);
  const wrapped = new Error('private outer', { cause:cleanup });
  const secondary: unknown[] = [];
  expect(classifyCaughtEnvironmentFailure(wrapped, false, false, secondary)).toBe(true);
  expect(secondary[0]).toBeInstanceOf(CommandCustodyUnsettledError);
  const ordinary: unknown[] = [];
  expect(classifyCaughtEnvironmentFailure(new Error('ordinary', { cause:new Error('ordinary cause') }), false, false, ordinary)).toBe(false);
  expect(ordinary).toEqual([]);
  const marker = new CommandCustodyUnsettledError(undefined, false);
  const thrown = { cause:marker };
  expect(reportCliFailure(thrown, () => {}).custodyReport).toBe('local-call-returned');
  let traps = 0;
  const aggregate = new AggregateError([], 'private');
  Object.defineProperty(aggregate, 'errors', { value:new Proxy([marker], {
    getOwnPropertyDescriptor() { traps++; return undefined; },
  }) });
  const unknown: unknown[] = [];
  expect(classifyCaughtEnvironmentFailure(aggregate, false, false, unknown)).toBe(true);
  expect(unknown[0]).toBeInstanceOf(FailureClassificationUncertainError);
  expect(traps).toBe(0);
});

test('opaque non-Proxy wrappers preserve safe own lifecycle causes', () => {
  let traps = 0;
  const hostile = new Proxy(Error.prototype, { getPrototypeOf() { traps++; return Object.prototype; },
    getOwnPropertyDescriptor(target, key) { traps++; return Reflect.getOwnPropertyDescriptor(target, key); } });
  const cleanup = new CommandCustodyCleanupError(new Error('private'), []);
  const outer = new Error('private outer', { cause:cleanup });
  Object.setPrototypeOf(outer, hostile);
  const secondary: unknown[] = [];
  expect(classifyCaughtEnvironmentFailure(outer, false, false, secondary)).toBe(true);
  expect(secondary[0]).toBeInstanceOf(CommandCustodyUnsettledError);
  expect(secondary[1]).toBeInstanceOf(FailureClassificationUncertainError);
  expect(traps).toBe(0);
  const marker = new CommandCustodyUnsettledError(undefined, false);
  Object.setPrototypeOf(marker, null);
  const result = reportCliFailure(marker, () => {});
  expect(result.custodyReport).toBe('local-call-returned');
  expect(result.discoveryReport).toBe('unknown-local-call-returned');
  const arrayOuter = new AggregateError([cleanup], 'private array');
  Object.setPrototypeOf(arrayOuter, null);
  const arraySecondary: unknown[] = [];
  expect(classifyCaughtEnvironmentFailure(arrayOuter, false, false, arraySecondary)).toBe(true);
  expect(arraySecondary[0]).toBeInstanceOf(CommandCustodyUnsettledError);
  expect(arraySecondary[1]).toBeInstanceOf(FailureClassificationUncertainError);
  expect(traps).toBe(0);
});

test('unbranded lifecycle prototypes report unknown and cannot supply marker fields', () => {
  const { WatcherAcquisitionUncertainError } = require('../src/runtime-launch.ts') as typeof import('../src/runtime-launch.ts');
  for (const forged of [Object.create(CommandCustodyUnsettledError.prototype),
    Object.setPrototypeOf(new Error('private'), CommandCustodyUnsettledError.prototype)]) {
    Object.defineProperties(forged, { launchAttempted:{ value:false }, summary:{ value:{ scanSettled:true, failed:false } } });
    const output: string[] = [], report = reportCliFailure(forged, (line) => { output.push(line); });
    expect(report.custodyReport).toBe('not-needed');
    expect(report.discoveryReport).toBe('unknown-local-call-returned');
    expect(output.join('\n')).not.toContain('biomancy-command-custody-unsettled');
    const secondary: unknown[] = [];
    expect(classifyCaughtEnvironmentFailure(forged, false, false, secondary)).toBe(true);
    expect(secondary[0]).toBeInstanceOf(FailureClassificationUncertainError);
    let uncertain = 0;
    reportWatchRefreshFailure(forged, { stopping:() => true, uncertain:() => { uncertain++; }, signal:() => {}, secondary:() => {} });
    expect(uncertain).toBe(1);
  }
  for (const Constructor of [CommandCustodyCleanupError, WatcherAcquisitionUncertainError, FailureClassificationUncertainError]) {
    const forged = Object.create(Constructor.prototype);
    const secondary: unknown[] = [], report = reportCliFailure(forged, () => {});
    expect(classifyCaughtEnvironmentFailure(forged, false, false, secondary)).toBe(true);
    expect(secondary[0]).toBeInstanceOf(FailureClassificationUncertainError);
    expect(report.watcherReport).toBe('not-needed');
    expect(report.discoveryReport).toBe('unknown-local-call-returned');
    let uncertain = 0;
    reportWatchRefreshFailure(forged, { stopping:() => true, uncertain:() => { uncertain++; }, signal:() => {}, secondary:() => {} });
    expect(uncertain).toBe(1);
  }
});

test('genuine custody summaries reject proxy and accessor fields without invoking them', () => {
  let traps = 0, getters = 0;
  const proxy = new Proxy({}, { get() { traps++; return true; },
    getOwnPropertyDescriptor() { traps++; return undefined; } });
  const accessor = Object.defineProperty({}, 'scanSettled', { get() { getters++; return true; } });
  for (const summary of [proxy, accessor]) {
    const marker = new CommandCustodyUnsettledError(summary as never, true);
    const output: string[] = [], report = reportCliFailure(marker, (line) => { output.push(line); });
    expect(report.custodyReport).toBe('unknown-local-call-returned');
    expect(JSON.parse(output[0]!).type).toBe('biomancy-command-custody-unknown');
  }
  expect(traps).toBe(0); expect(getters).toBe(0);
});

test('watch refresh retains uncertainty for nested lifecycle markers', () => {
  const { WatcherAcquisitionUncertainError, createWatchFailureLatch } = require('../src/runtime-launch.ts') as typeof import('../src/runtime-launch.ts');
  const { assertProjectWatchCoverage } = require('../src/cli.ts') as typeof import('../src/cli.ts');
  const watcher = new WatcherAcquisitionUncertainError(new Error('private'), 'factory', []);
  const wrapped = new Error('private outer', { cause:watcher });
  let uncertain = 0, signalled: unknown;
  const actions = { stopping:() => true, uncertain:() => { uncertain++; }, signal:(error:unknown) => { signalled = error; }, secondary:() => {} };
  reportWatchRefreshFailure(wrapped, actions);
  expect(uncertain).toBe(1); expect(signalled).toBe(wrapped);
  const stop = { requested:true }, latch = createWatchFailureLatch(stop, () => {});
  let intentional: unknown;
  try { assertProjectWatchCoverage(undefined, latch, stop, true); } catch (error) { intentional = error; }
  Object.defineProperty(intentional as object, 'cause', { value:watcher });
  uncertain = 0; signalled = undefined;
  reportWatchRefreshFailure(intentional, actions);
  expect(uncertain).toBe(1); expect(signalled).toBe(intentional);
  uncertain = 0; signalled = undefined;
  const benign = new Error('ordinary', { cause:new Error('ordinary cause') });
  reportWatchRefreshFailure(benign, actions);
  expect(uncertain).toBe(0); expect(signalled).toBe(benign);
});

test('all lifecycle marker types survive nested refresh causes and arrays', () => {
  const { WatcherAcquisitionUncertainError } = require('../src/runtime-launch.ts') as typeof import('../src/runtime-launch.ts');
  const markers = [new CommandCustodyCleanupError(new Error('private'), []),
    new CommandCustodyUnsettledError(undefined, false),
    new WatcherAcquisitionUncertainError(new Error('private'), 'factory', []),
    new FailureClassificationUncertainError()];
  for (const marker of markers) {
    for (const wrapper of [new Error('private', { cause:marker }), new AggregateError([marker], 'private')]) {
      let uncertain = 0, signalled: unknown;
      reportWatchRefreshFailure(wrapper, { stopping:() => true, uncertain:() => { uncertain++; },
        signal:(error) => { signalled = error; }, secondary:() => {} });
      expect(uncertain).toBe(1); expect(signalled).toBe(wrapper);
    }
  }
});

test('genuine marker identities do not hide their own safe lifecycle children', () => {
  const { WatcherAcquisitionUncertainError } = require('../src/runtime-launch.ts') as typeof import('../src/runtime-launch.ts');
  const custody = new CommandCustodyUnsettledError(undefined, false);
  const watcher = new WatcherAcquisitionUncertainError(custody, 'factory', []);
  const lines: string[] = [], result = reportCliFailure(watcher, (line) => { lines.push(line); });
  expect(result.custodyReport).toBe('local-call-returned');
  expect(result.watcherReport).toBe('local-call-returned');
  expect(result.discoveryReport).toBe('not-needed');
  expect(lines.some((line) => line.includes('biomancy-command-custody-unsettled'))).toBe(true);
  expect(lines.some((line) => line.includes('biomancy-watcher-acquisition-uncertain'))).toBe(true);
  Object.defineProperty(custody, 'cause', { value:watcher });
  const inverse = reportCliFailure(custody, () => {});
  expect(inverse.custodyReport).toBe('local-call-returned');
  expect(inverse.watcherReport).toBe('local-call-returned');
  const classification = new FailureClassificationUncertainError();
  Object.defineProperty(classification, 'errors', { value:[custody, watcher] });
  const nested = reportCliFailure(classification, () => {});
  expect(nested.custodyReport).toBe('local-call-returned');
  expect(nested.watcherReport).toBe('local-call-returned');
  expect(nested.discoveryReport).toBe('unknown-local-call-returned');
});

test('inherited status fields are represented as null without invoking getters', () => {
  let getters = 0;
  const summary = Object.create({ get scanSettled() { getters++; return true; } });
  const marker = new CommandCustodyUnsettledError(summary, false);
  const output: string[] = [], result = reportCliFailure(marker, (line) => { output.push(line); });
  expect(result.custodyReport).toBe('local-call-returned');
  expect(JSON.parse(output[0]!).scanSettled).toBeNull();
  expect(getters).toBe(0);
});

test('each distinct lifecycle marker is reported with conservative aggregate status', () => {
  const { WatcherAcquisitionUncertainError } = require('../src/runtime-launch.ts') as typeof import('../src/runtime-launch.ts');
  const first = new CommandCustodyUnsettledError({ scanSettled:true, failed:false } as never, true);
  const second = new CommandCustodyUnsettledError({ scanSettled:false, failed:true } as never, false);
  const watcherA = new WatcherAcquisitionUncertainError(new Error('private'), 'factory', []);
  const watcherB = new WatcherAcquisitionUncertainError(new Error('private'), 'attachment', []);
  for (const markers of [[first, second, watcherA, watcherB], [second, first, watcherB, watcherA]]) {
    const lines: string[] = [], report = reportCliFailure(new AggregateError(markers, 'private'), (line) => { lines.push(line); });
    const records = lines.filter((line) => line.startsWith('{')).map((line) => JSON.parse(line));
    expect(report.custodyReport).toBe('local-call-returned');
    expect(report.watcherReport).toBe('local-call-returned');
    expect(records.filter((item) => item.type === 'biomancy-command-custody-unsettled').map((item) => item.failed)).toEqual(markers.slice(0, 2).map((item) => item === first ? false : true));
    expect(records.filter((item) => item.type === 'biomancy-watcher-acquisition-uncertain').map((item) => item.stage)).toEqual(markers.slice(2).map((item) => item === watcherA ? 'factory' : 'attachment'));
  }
  let traps = 0;
  const unknown = new CommandCustodyUnsettledError(new Proxy({}, { get() { traps++; return true; } }) as never, false);
  const lines: string[] = [], report = reportCliFailure(new AggregateError([first, unknown, first], 'private'), (line) => { lines.push(line); });
  expect(report.custodyReport).toBe('unknown-local-call-returned');
  expect(lines.filter((line) => line.includes('biomancy-command-custody-')).length).toBe(2);
  expect(traps).toBe(0);
  let writes = 0;
  const failed = reportCliFailure(new AggregateError([first, second], 'private'), (line) => {
    if (line.startsWith('{') && ++writes === 2) throw new Error('private synthetic writer failure');
  });
  expect(failed.custodyReport).toBe('failed');
  let firstAttempt = 0;
  const earlierFailure = reportCliFailure(new AggregateError([first, second], 'private'), (line) => {
    if (line.startsWith('{') && ++firstAttempt === 1) throw new Error('private first writer failure');
  });
  expect(earlierFailure.custodyReport).toBe('failed');
  expect(firstAttempt).toBe(2);
});

test('safe cleanup causes retain nested lifecycle evidence without invoking traps', () => {
  const { WatcherAcquisitionUncertainError } = require('../src/runtime-launch.ts') as typeof import('../src/runtime-launch.ts');
  const custody = new CommandCustodyUnsettledError(undefined, false);
  const watcher = new WatcherAcquisitionUncertainError(new Error('private'), 'factory', [custody]);
  const lines: string[] = [], report = reportCliFailure(watcher, (line) => { lines.push(line); });
  expect(report.watcherReport).toBe('local-call-returned');
  expect(report.custodyReport).toBe('local-call-returned');
  expect(lines.join('\n')).not.toContain('private');
  const cleanup = new CommandCustodyCleanupError(new Error('private'), [watcher]);
  const nested = reportCliFailure(cleanup, () => {});
  expect(nested.watcherReport).toBe('local-call-returned');
  expect(nested.custodyReport).toBe('unknown-local-call-returned');
  expect(nested.discoveryReport).toBe('unknown-local-call-returned');
  let traps = 0;
  const hostile = new Proxy(Error.prototype, { getPrototypeOf() { traps++; return Object.prototype; } });
  Object.setPrototypeOf(watcher, hostile);
  const opaque = reportCliFailure(watcher, () => {});
  expect(opaque.watcherReport).toBe('local-call-returned');
  expect(opaque.custodyReport).toBe('local-call-returned');
  expect(opaque.discoveryReport).toBe('unknown-local-call-returned');
  expect(traps).toBe(0);
});

test('a fake watcher attachment cleanup preserves nested custody uncertainty', () => {
  const { createWatchFailureLatch, WatcherAcquisitionUncertainError } = require('../src/runtime-launch.ts') as typeof import('../src/runtime-launch.ts');
  const cleanup = new CommandCustodyCleanupError(new Error('private synthetic'), []);
  const fake = { on() { throw new Error('private synthetic'); }, close() { throw cleanup; }, unref() {} };
  let thrown: unknown;
  try { createWatchFailureLatch({ requested:false }, () => {}).attach(fake as never); } catch (error) { thrown = error; }
  expect(thrown).toBeInstanceOf(WatcherAcquisitionUncertainError);
  const secondary: unknown[] = [];
  expect(classifyCaughtEnvironmentFailure(thrown, false, true, secondary)).toBe(true);
  expect(secondary.some((item) => item instanceof CommandCustodyUnsettledError)).toBe(true);
  const lines: string[] = [], report = reportCliFailure(thrown, (line) => { lines.push(line); });
  expect(report.watcherReport).toBe('local-call-returned');
  expect(report.custodyReport).toBe('unknown-local-call-returned');
  expect(lines.some((line) => line.includes('biomancy-command-custody-unknown'))).toBe(true);
  expect(lines.join('\n')).not.toContain('private');
});
