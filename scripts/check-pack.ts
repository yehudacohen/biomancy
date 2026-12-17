// Publishing guardrail: the packed package holds only its exported ESM/types,
// public docs, README, manifest and LICENSE, with zero runtime dependencies
// and every export target present.
const pack = Bun.spawnSync(['npm', 'pack', '--dry-run', '--json', '--ignore-scripts'], { stdout: 'pipe', stderr: 'pipe' });
if (pack.exitCode !== 0) { console.error(pack.stderr.toString()); process.exit(1); }
const [{ files }] = JSON.parse(pack.stdout.toString()) as [{ files: { path: string }[] }];
const paths = files.map(file => file.path);
const allowed = (path: string) => /^(?:src|docs)\//u.test(path) || ['README.md', 'package.json', 'LICENSE'].includes(path);
const manifest = await Bun.file('package.json').json() as {
  exports: Record<string, Record<string, string>>;
  dependencies?: Record<string, string>;
};
const targets = Object.values(manifest.exports).flatMap(entry => Object.values(entry)).map(target => target.replace(/^\.\//u, ''));
const runtimeDeps = Object.keys(manifest.dependencies ?? {});
const problems = [
  ...paths.filter(path => !allowed(path)).map(path => `unexpected packed file ${path}`),
  ...paths.filter(path => path.endsWith('.ts') && !path.endsWith('.d.ts')).map(path => `uncompiled TypeScript file ${path} is packed`),
  ...targets.filter(target => !paths.includes(target)).map(target => `export target ${target} is not packed`),
  ...runtimeDeps.map(dep => `unexpected runtime dependency ${dep} (member-slot must remain zero-dependency)`),
  ...(paths.includes('LICENSE') ? [] : ['no LICENSE file is packed']),
];
for (const problem of problems) console.error(problem);
console.log(`${paths.length} packed files, ${targets.length} export targets, ${runtimeDeps.length} runtime dependencies`);
process.exit(problems.length ? 1 : 0);
