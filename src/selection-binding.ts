// One process-local selection installed by the watched wrapper before the program import.
// This module does not authenticate the parent, loader, program or module identity.
let selection: string | undefined;

export function bindWatchedSelection(text: unknown): void {
  if (typeof text !== 'string' || !text || Buffer.byteLength(text, 'utf8') > 256 * 1024) {
    throw new Error('Invalid watched selection binding');
  }
  if (selection !== undefined && selection !== text) throw new Error('Watched selection binding differs');
  selection = text;
}

export function watchedSelection(): string | undefined {
  return selection;
}
