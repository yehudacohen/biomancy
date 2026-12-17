// Bun 1.3.10 maps bare 'undici' to a compatibility shim; this subpath loads
// the actual pinned package and its direct dispatcher.
import { Agent, fetch as directFetch } from 'undici/index.js';

/** Literal-loopback-only request with an explicit direct dispatcher. */
export async function localRequest(target: URL, route: string, method: string, body: unknown, bearer: string): Promise<{ status: number; body: unknown }> {
  if (target.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(target.hostname) || target.username || target.password ||
      target.pathname !== '/' || target.search || target.hash || !route.startsWith('/') || route.startsWith('//') || /[\\\r\n]/.test(route)) {
    throw new Error('Only a literal loopback HTTP origin is supported');
  }
  const url = new URL(route, target);
  if (url.origin !== target.origin) throw new Error('Local request escaped its target');
  const dispatcher = new Agent();
  const signal = AbortSignal.timeout(2500);
  try {
    const response = await directFetch(url.href, {
      method, dispatcher, redirect: 'error', signal,
      headers: { authorization: `Bearer ${bearer}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const reader = response.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (reader) for (;;) {
      const { done, value } = await new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
        if (signal.aborted) { reject(new Error('Local request timed out')); return; }
        const abort = () => reject(new Error('Local request timed out'));
        signal.addEventListener('abort', abort, { once: true });
        reader.read().then(
          (result) => { signal.removeEventListener('abort', abort); resolve(result); },
          (error) => { signal.removeEventListener('abort', abort); reject(error); },
        );
      });
      if (done) break;
      size += value.length;
      if (size > 1024 * 1024) throw new Error('Response too large');
      chunks.push(value);
    }
    let parsed: unknown;
    try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { throw new Error('Invalid local response'); }
    return { status: response.status, body: parsed };
  } finally { await dispatcher.destroy(); }
}
