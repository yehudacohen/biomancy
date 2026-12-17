import { test } from 'bun:test';

// The case temporarily instruments the FileHandle prototype and is run alone.
if (process.env.BIOMANCY_RELATIVE_COMPETITOR_RACE_TEST === '1') {
  await import('./relative-competitor-race-cases.ts');
} else {
  test.skip('relative competitor timing requires isolated opt-in', () => {});
}
