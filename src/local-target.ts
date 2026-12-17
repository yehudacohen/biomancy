/** Initial dev-only transport boundary: explicit literal loopback HTTP origin. */
export function localTarget(value: string): string {
  let url: URL;
  if (!/^http:\/\/(?:127\.0\.0\.1|\[::1\])(?::[0-9]{1,5})?\/?$/.test(value)) {
    throw new Error('Target must be a literal loopback HTTP origin');
  }
  try { url = new URL(value); } catch { throw new Error('Target must be a literal loopback HTTP origin'); }
  if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Target must be a literal loopback HTTP origin');
  }
  return url.origin;
}
