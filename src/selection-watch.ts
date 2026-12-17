import { createHash } from 'node:crypto';
import { types } from 'node:util';
import path from 'node:path';
import { rootSourcePaths, watchModule, workspaceSourcePaths } from './cli.ts';

type Entry = readonly [name: string, path: string];
type Selection = Readonly<{ text: string; digest: string; anchor?: string; entries: readonly Entry[] }>;
type ScanOperations = Parameters<typeof workspaceSourcePaths>[2];

const EXCLUDED = new Set(['.git', '.alchemy', '.biomancy', 'node_modules', 'dist', 'build', 'coverage', 'generated', '.next', '.cache']);
const SECRET = /^(?:\.env(?:\..*)?|.*\.(?:pem|key|p12|pfx)|id_rsa|(?:.*[._-])?(?:secret|credentials?|password|token|private[_-]?key)(?:[._-].*)?)$/i;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

/** Restrict this prospective selection to the installed source-capture subset. */
function entryRoot(entry: string): { workspace?: string } {
  if (!entry || entry.length > 4096 || entry.includes('\\') || entry.includes(':') || /[\x00-\x1f\x7f]/.test(entry)) {
    throw new Error('Invalid selected source entry');
  }
  const parts = entry.split('/');
  if (parts.length > 128 || parts.some((part) => !part || part === '.' || part === '..' || !/^[A-Za-z0-9._-]+$/.test(part) || SECRET.test(part)) ||
      !/\.tsx?$/.test(entry) || /\.d(?:\..*)?\.tsx?$/i.test(parts[parts.length - 1]) ||
      /(?:^|[._-])generated\.tsx?$/i.test(parts[parts.length - 1])) {
    throw new Error('Invalid selected source entry');
  }
  if (parts[0] === 'src' && parts.length >= 2 && !parts.some((part) => EXCLUDED.has(part))) return {};
  if (parts[0] === 'packages' && parts.length >= 4 && parts[2] === 'src' &&
      /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(parts[1]) && !parts.some((part) => EXCLUDED.has(part.toLowerCase()))) {
    return { workspace: `packages/${parts[1]}/src` };
  }
  throw new Error('Invalid selected source entry');
}

/** Parse a canonical, bounded array-only selection; this does not authenticate its supplier. */
export function parseSelection(text: unknown): Selection {
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > 256 * 1024) throw new Error('Invalid component selection');
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new Error('Invalid component selection'); }
  if (!Array.isArray(parsed) || parsed.length !== 2 || parsed[0] !== 'biomancy.selection/v1' ||
      !Array.isArray(parsed[1]) || parsed[1].length < 1 || parsed[1].length > 64 || JSON.stringify(parsed) !== text) {
    throw new Error('Invalid component selection');
  }
  const entries: Entry[] = [];
  const roots = new Set<string>();
  const workspaceEntries: string[] = [];
  const pathAliases = new Map<string, { spelling: string; file: boolean }>();
  const componentNames = new Set<string>();
  let previous = '';
  for (const pair of parsed[1]) {
    if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || typeof pair[1] !== 'string' ||
        !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(pair[0]) || (previous && pair[0] <= previous)) {
      throw new Error('Invalid component selection');
    }
    const foldedName = pair[0].toLowerCase();
    if (componentNames.has(foldedName)) throw new Error('Ambiguous component names');
    componentNames.add(foldedName);
    previous = pair[0];
    const root = entryRoot(pair[1]);
    const parts = pair[1].split('/');
    for (let count = 1; count <= parts.length; count++) {
      const spelling = parts.slice(0, count).join('/'), file = count === parts.length;
      const folded = spelling.toLowerCase(), priorPath = pathAliases.get(folded);
      if (priorPath && (priorPath.spelling !== spelling || priorPath.file !== file)) {
        throw new Error('Ambiguous selected source entries');
      }
      pathAliases.set(folded, { spelling, file });
    }
    if (root.workspace) { roots.add(root.workspace); workspaceEntries.push(pair[1]); }
    entries.push(Object.freeze([pair[0], pair[1]]) as Entry);
  }
  if (roots.size > 1 || (entries.some(([name]) => name === 'Type') && entries.some(([name]) => name === 'FQN'))) {
    throw new Error('Unsupported component selection');
  }
  workspaceEntries.sort();
  return Object.freeze({ text, digest: hash(text), anchor: workspaceEntries[0], entries: Object.freeze(entries) });
}

/** Compare the actual supplied plain component map without invoking accessors. */
export function assertSelection(text: unknown, components: unknown): Selection {
  const selection = parseSelection(text);
  if (typeof components !== 'object' || components === null || Array.isArray(components) || types.isProxy(components)) {
    throw new Error('Component selection differs');
  }
  const prototype = Object.getPrototypeOf(components);
  if (prototype !== Object.prototype && prototype !== null) throw new Error('Component selection differs');
  const keys = Reflect.ownKeys(components);
  if (keys.length !== selection.entries.length || keys.some((key) => typeof key !== 'string')) {
    throw new Error('Component selection differs');
  }
  for (const [name, entry] of selection.entries) {
    const descriptor = Object.getOwnPropertyDescriptor(components, name);
    if (!descriptor || !descriptor.enumerable || !('value' in descriptor) || descriptor.value !== entry) {
      throw new Error('Component selection differs');
    }
  }
  return selection;
}

/** Build an opt-in watch module for a supplied selection and matching component map. */
export async function prepareSelectionWatch(project: string, text: unknown, components: unknown,
  testOperations?: ScanOperations, assertWatchCoverage?: () => void): Promise<Readonly<{
    selectionDigest: string; workspaceShape: string; files: readonly string[]; module: string;
  }>> {
  const selection = assertSelection(text, components);
  const discovered = selection.anchor === undefined
    ? await rootSourcePaths(project, testOperations, assertWatchCoverage)
    : await workspaceSourcePaths(project, selection.anchor, testOperations, assertWatchCoverage);
  assertSelection(text, components);
  const files = new Set(discovered.files);
  for (const [, entry] of selection.entries) {
    if (!files.has(path.join(project, ...entry.split('/')))) throw new Error('Selected source entry is unavailable');
  }
  const fingerprint = hash(JSON.stringify(['biomancy.selection-watch/v1', selection.digest, discovered.workspaceShape]));
  return Object.freeze({ selectionDigest: selection.digest, workspaceShape: discovered.workspaceShape,
    files: Object.freeze([...discovered.files]), module: watchModule(discovered.files, fingerprint) });
}
