import { expect, test } from 'bun:test';
import { devNull } from 'node:os';
import path from 'node:path';
import { BUN_LAUNCH_FLAGS, componentBuildArgv, runtimeLaunchEnvironment } from '../src/runtime-launch.ts';

test('the owned launcher replaces inherited Bun options while preserving its captured runtime selection', () => {
  const launch = { directory: '/tmp/owned-runtime', executable: '/tmp/owned-runtime/bun', target: '/opt/bin/bun',
    directoryIdentity: 'directory', linkIdentity: 'link' };
  const env = { BUN_OPTIONS: '--preload=untrusted.ts', ...runtimeLaunchEnvironment(launch, '/usr/bin:/bin') };
  expect(env.BUN_OPTIONS).toBe(`--no-install --no-env-file --config=${devNull}`);
  expect(env.npm_execpath).toBe(launch.executable);
  expect(env.PATH.split(path.delimiter).slice(0, 2)).toEqual([launch.directory, path.dirname(launch.target)]);
});

test('component builds keep the same flags when their provider supplies a separate environment', () => {
  const args = ['--project', '/tmp/a project', '--component', 'greeting'];
  expect(componentBuildArgv('/runtime/bun', '/runtime/compile-cli.ts', args)).toEqual([
    '/runtime/bun', '--no-install', '--no-env-file', `--config=${devNull}`, '/runtime/compile-cli.ts', ...args,
  ]);
  expect(BUN_LAUNCH_FLAGS).toEqual(['--no-install', '--no-env-file', `--config=${devNull}`]);
  expect(args).toEqual(['--project', '/tmp/a project', '--component', 'greeting']);
});
