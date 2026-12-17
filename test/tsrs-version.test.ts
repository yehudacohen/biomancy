import { expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertSupportedTsrs, buildComponent, compilerIdentity, SUPPORTED_TSRS_RELEASE } from '../src/compiler.ts';
import { createProgramStack } from '../src/stack.ts';

const realCompiler = process.env.BIOMANCY_TSRS;

test('the declared native tsrs release is accepted and a different release is refused before build or stack preparation', async () => {
  if (!realCompiler || !existsSync(realCompiler)) throw new Error('SETUP: BIOMANCY_TSRS must name the pinned native compiler');
  const manifest = JSON.parse(readFileSync(join(import.meta.dir, '../package.json'), 'utf8'));
  expect(manifest.devDependencies.tsrs).toBe(SUPPORTED_TSRS_RELEASE);
  const actual = compilerIdentity(realCompiler);
  expect(() => assertSupportedTsrs(actual)).not.toThrow();
  for (const version of [actual.version + ' extra', actual.version.replace(SUPPORTED_TSRS_RELEASE, `${SUPPORTED_TSRS_RELEASE}-modified`),
    actual.version.replace('b85298b6a81f', '000000000000')]) {
    expect(() => assertSupportedTsrs({ version })).toThrow('Unsupported tsrs release');
  }
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'biomancy-tsrs-pin-')));
  const project = join(root, 'project'), tool = join(root, 'tool'), marker = join(root, 'unexpected-build');
  const envNames = ['BIOMANCY_PROJECT_DIR', 'BIOMANCY_ACTOR_DIR', 'BIOMANCY_TSRS', 'BIOMANCY_TARGET_ID',
    'BIOMANCY_TARGET_URL', 'BIOMANCY_EXCLUSIVE_TARGET', 'BIOMANCY_UPDATE_TOKEN'] as const;
  const previous = Object.fromEntries(envNames.map((name) => [name, process.env[name]]));
  try {
    mkdirSync(join(project, 'src'), { recursive: true });
    mkdirSync(tool);
    writeFileSync(join(project, 'package.json'), '{"private":true,"type":"module"}\n');
    writeFileSync(join(project, 'tsconfig.json'), '{"compilerOptions":{"target":"ES2022","module":"ESNext"}}\n');
    writeFileSync(join(project, 'src/entry.ts'), 'export default async () => 1;\n');
    writeFileSync(join(tool, 'lib.probe.d.ts'), 'declare const probe: number;\n');
    const fake = join(tool, 'tsrs');
    const quotedMarker = `'${marker.replaceAll("'", "'\\''")}'`;
    writeFileSync(fake, `#!/bin/sh\nif [ "$1" = "--version" ]; then printf '%s\\n' 'Version 7.1.0-dev.20260930.4 (tsrs 99.0.0, microsoft/TypeScript@b85298b6a81f)'; else printf invoked > ${quotedMarker}; fi\n`);
    chmodSync(fake, 0o700);
    const recorded = compilerIdentity(fake);
    expect(recorded.version).toContain('tsrs 99.0.0');
    expect(() => assertSupportedTsrs(recorded)).toThrow('Unsupported tsrs release');
    await expect(buildComponent({ projectDir: project, entry: 'src/entry.ts', compilerPath: fake, workDir: root }))
      .rejects.toThrow('Unsupported tsrs release');
    expect(existsSync(marker)).toBe(false);
    Object.assign(process.env, { BIOMANCY_PROJECT_DIR: project, BIOMANCY_ACTOR_DIR: join(root, 'actor'),
      BIOMANCY_TSRS: fake, BIOMANCY_TARGET_ID: 'fixture', BIOMANCY_TARGET_URL: 'http://127.0.0.1:1',
      BIOMANCY_EXCLUSIVE_TARGET: '1', BIOMANCY_UPDATE_TOKEN: 'synthetic-test-token' });
    await expect(createProgramStack({ name: 'fixture', programRevision: 'v1', components: { entry: 'src/entry.ts' } }))
      .rejects.toThrow('Unsupported tsrs release');
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(join(root, 'actor'))).toBe(false);
  } finally {
    for (const name of envNames) {
      const value = previous[name];
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
}, 10000);
