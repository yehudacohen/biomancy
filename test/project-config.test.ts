import { expect, test } from 'bun:test';
import ts from 'typescript';
import { parseProjectConfig } from '../src/snapshot.ts';
import { compilerOptionsForConfig } from '../src/compiler.ts';

test('parses commented TypeScript config with JSX and selected ambient types', () => {
  const parsed = parseProjectConfig(`{
    // Keep the worker's type environment and JSX transform.
    "compilerOptions": { "module": "ESNext", "moduleResolution": "Bundler",
      "jsx": "react-jsx", "types": ["fixture-env"], },
  }`);
  expect(parsed.options.jsx).toBe(ts.JsxEmit.ReactJSX);
  expect(parsed.options.types).toEqual(['fixture-env']);
  expect((parsed.config.compilerOptions as { types: string[] }).types).toEqual(['fixture-env']);
});

test('passes JSX and configured types into the synthetic build options', () => {
  const options = compilerOptionsForConfig(`{ // comment
    "compilerOptions": { "module": "ESNext", "moduleResolution": "Bundler",
      "jsx": "react-jsx", "types": ["fixture-env"], }
  }`);
  expect(options.jsx).toBe('react-jsx');
  expect(options.types).toEqual(['fixture-env']);
});

test('reports invalid options and does not resolve inherited files from disk', () => {
  expect(() => parseProjectConfig('{ "compilerOptions": { "jsx": "not-a-mode" } }')).toThrow(/jsx/i);
  expect(() => parseProjectConfig('{ "extends": "./base.json" }')).toThrow(/Extended or referenced/);
});
