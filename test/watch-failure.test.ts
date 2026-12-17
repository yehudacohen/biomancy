import { expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import type { FSWatcher } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { createWatchFailureLatch } from '../src/runtime-launch.ts';

const families = ['project', 'compiler', 'compiler ancestor', 'runtime', 'runtime link', 'runtime link parent', 'dependency'];
const asWatcher = (emitter: EventEmitter) => emitter as unknown as FSWatcher;

for (const family of families) {
  test(`a ${family} watcher error latches the cause and requests stop`, () => {
    let requests = 0, reports = 0;
    const stop = { requested: false, request: () => { requests++; } };
    const latch = createWatchFailureLatch(stop, () => { reports++; });
    const emitter = new EventEmitter(), failure = new Error(`synthetic ${family} failure`);
    expect(latch.attach(asWatcher(emitter))).toBe(asWatcher(emitter));
    expect(emitter.emit('error', failure)).toBe(true);
    expect(stop.requested).toBe(true);
    expect(requests).toBe(1);
    expect(reports).toBe(1);
    expect(latch.first()?.cause).toBe(failure);
    expect(latch.first()?.alreadyStopping).toBe(false);
  });
}

test('reentrant and later watcher errors retain the first cause and do not request stop twice', () => {
  const first = new EventEmitter(), later = new EventEmitter();
  const original = new Error('first'), subsequent = new Error('later');
  let requests = 0, reports = 0;
  const stop = { requested: false, request: () => { requests++; later.emit('error', subsequent); } };
  const latch = createWatchFailureLatch(stop, () => { reports++; });
  latch.attach(asWatcher(first)); latch.attach(asWatcher(later));
  first.emit('error', original);
  later.emit('error', subsequent);
  expect(latch.first()?.cause).toBe(original);
  expect(requests).toBe(1);
  expect(reports).toBe(1);
});

test('an existing stop is not requested again and remains the earlier stop', () => {
  const emitter = new EventEmitter(), original = new Error('watch failed after stop');
  let requests = 0, reports = 0;
  const stop = { requested: true, request: () => { requests++; } };
  const latch = createWatchFailureLatch(stop, () => { reports++; });
  latch.attach(asWatcher(emitter));
  emitter.emit('error', original);
  expect(stop.requested).toBe(true);
  expect(latch.first()?.cause).toBe(original);
  expect(latch.first()?.alreadyStopping).toBe(true);
  expect(requests).toBe(0);
  expect(reports).toBe(1);
});

test('secondary reporting and stop-request failures do not replace the first watcher cause', () => {
  const emitter = new EventEmitter(), original = new Error('watcher');
  const stop = { requested: false, request: () => { throw new Error('stop request'); } };
  const latch = createWatchFailureLatch(stop, () => { throw new Error('reporting'); });
  latch.attach(asWatcher(emitter));
  expect(() => emitter.emit('error', original)).not.toThrow();
  expect(stop.requested).toBe(true);
  expect(latch.first()?.cause).toBe(original);
});

test('every CLI watcher site acquires through the same owned latch and parser setup observes stop', () => {
  const file = path.join(import.meta.dir, '../src/cli.ts');
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const watches: string[] = [], parserChecks: ts.CallExpression[] = [];
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'watch') {
      const parent = node.parent;
      const acquisition = parent.parent;
      expect(ts.isArrowFunction(parent) && parent.body === node && ts.isCallExpression(acquisition) &&
        ts.isIdentifier(acquisition.expression) && acquisition.expression.text === 'createOwnedWatcher' &&
        acquisition.arguments[0]?.getText(source) === 'watchFailure' && acquisition.arguments[1] === parent).toBe(true);
      watches.push(node.arguments[0]!.getText(source));
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'assertParserSelectionCurrent') parserChecks.push(node);
    ts.forEachChild(node, visit);
  }
  visit(source);
  expect(watches.sort()).toEqual(['project', 'path.dirname(compilerFile)', 'path.dirname(segment)',
    'path.dirname(runtimeFile)', 'capturedLaunch.directory', 'actor', 'directory'].sort());
  expect(parserChecks).toHaveLength(1);
  expect(parserChecks[0]!.arguments[3]?.getText(source)).toBe('assertSetupCanContinue');
});
