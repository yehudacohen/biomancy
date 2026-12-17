import { expect, test } from 'bun:test';
import { summarizeCapturedInputs } from '../src/source-current.ts';
import type { Snapshot } from '../src/snapshot.ts';

const id = 'sha256:' + 'a'.repeat(64);
const snapshot: Snapshot = {
  snapshotId: id,
  projectDir: '/private/example/snapshot',
  parserVersion: '5.9.3',
  reused: false,
  files: [
    { path: 'package.json', sha256: 'b'.repeat(64), bytes: 20 },
    { path: 'src/a.ts', sha256: 'a'.repeat(64), bytes: 11 },
    { path: 'src/b.ts', sha256: 'b'.repeat(64), bytes: 11 },
    { path: 'src/shared.ts', sha256: 'c'.repeat(64), bytes: 12 },
    { path: 'tsconfig.json', sha256: 'd'.repeat(64), bytes: 24 },
  ],
};

test('captured input summary ties each selected entry to a snapshot without source content or paths outside the project', () => {
  const entries = { beta: 'src/b.ts', alpha: 'src/a.ts' };
  const inputSnapshot = { ...snapshot, files: [...snapshot.files] };
  const captured = new Map([['alpha', inputSnapshot], ['beta', inputSnapshot]]);
  const output = summarizeCapturedInputs(entries, captured);
  expect(Object.keys(output)).toEqual(['alpha', 'beta']);
  expect(output.alpha).toEqual({ entry: 'src/a.ts', snapshotId: id, capturedFileCount: 5 });
  expect(output.beta).toEqual({ entry: 'src/b.ts', snapshotId: id, capturedFileCount: 5 });
  expect(JSON.stringify(output)).not.toContain('/private/example');
  expect(JSON.stringify(output)).not.toContain('src/shared.ts');
  expect(JSON.stringify(output)).not.toContain('parserVersion');
  entries.alpha = 'src/other.ts';
  inputSnapshot.files.push({ path: 'src/new.ts', sha256: 'e'.repeat(64), bytes: 1 });
  expect(output.alpha.entry).toBe('src/a.ts');
  expect(output.alpha.capturedFileCount).toBe(5);
});

test('a component without a valid captured identity is not reported', () => {
  expect(() => summarizeCapturedInputs({ a: 'src/a.ts' }, new Map())).toThrow('Missing captured source for a');
  const bad = { ...snapshot, snapshotId: 'not-an-id' };
  expect(() => summarizeCapturedInputs({ a: 'src/a.ts' }, new Map([['a', bad]]))).toThrow('Missing captured source for a');
  expect(() => summarizeCapturedInputs({ a: 'src/not-captured.ts' }, new Map([['a', snapshot]]))).toThrow('Missing captured source for a');
  expect(() => summarizeCapturedInputs({ a: '/private/a.ts' }, new Map([['a', snapshot]]))).toThrow('Missing captured source for a');
  expect(() => summarizeCapturedInputs({ a: 'src/../a.ts' }, new Map([['a', snapshot]]))).toThrow('Missing captured source for a');
});
