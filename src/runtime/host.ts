import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { createMemberSlot, type MemberSlot } from "./member-slot.js";

/** A deliberately small component contract, not an arbitrary hot-reload API. */
const COMPONENT_INTERFACE = "biomancy.component/v1";
const HOST_PROTOCOL = "biomancy.host/v2";
const MAX_FILES = 128;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_ARTIFACT_BYTES = 4 * 1024 * 1024;
const MAX_REQUEST_BYTES = 6 * 1024 * 1024;
const MAX_INVOKE_BYTES = 1024 * 1024;
const MAX_OPERATION_RECEIPTS = 10_000;
const STOP_REPORT_GRACE_MS = 200;

export type ArtifactFiles = Record<string, string>;
interface HostOptions {
  targetId: string;
  token: string;
  dataDir: string;
  hostname?: string;
  port?: number;
  /** Optional mTLS listener; all three PEM values are required. */
  tls?: { cert: string | Buffer; key: string | Buffer; ca: string | Buffer };
  /** Opt in to a bearer-free identity read on a guarded mTLS listener. */
  identityEndpoint?: boolean;
  /** May be called repeatedly before a request and its effects; rejection fences the request. */
  beforeRequest?: () => Promise<void>;
  /** Synchronous latch check, repeated immediately after async guards and before effects. */
  guardCurrent?: () => boolean;
  /** Maximum time to await asynchronous module initialization. */
  loadTimeoutMs?: number;
}

type ComponentFunction = (input: unknown, context: {
  call: (component: string, input: unknown) => Promise<unknown>;
}) => Promise<unknown>;
type Active = {
  artifactId: string;
  runtimeId: string;
  activationCount: number;
  generation: number;
  interfaceVersion: string;
  implementation: ComponentFunction;
};
type Prepared = { entry: string; root: string; names: string[] };
type OperationReceipt = { request: string; component: string; artifactId: string; generation: number | null };

interface StopReport {
  listenerStopRequested: true;
  listenerStopped: boolean;
  listenerStopFailed: boolean;
  unsettledLoads: number;
  unsettledRequests: number;
  trackedWorkSettled: boolean;
}

class RequestError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function validatePath(value: unknown): asserts value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 1024 ||
      value.startsWith("/") || value.includes("\\") || value.includes(":") ||
      /[\x00-\x1f\x7f]/.test(value) ||
      value.split("/").some((part) => part === "" || part === "." || part === "..")) {
    throw new RequestError(400, "Invalid artifact path");
  }
}

function validateComponent(value: unknown): asserts value is string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value)) {
    throw new RequestError(400, "Invalid component name");
  }
}

function decodeFiles(entry: unknown, files: unknown): { entry: string; files: Map<string, Buffer> } {
  validatePath(entry);
  if (!entry.endsWith(".js") && !entry.endsWith(".mjs")) {
    throw new RequestError(400, "Artifact entry must be JavaScript");
  }
  if (files === null || typeof files !== "object" || Array.isArray(files)) {
    throw new RequestError(400, "Artifact files must be an object");
  }
  const entries = Object.entries(files);
  if (entries.length === 0 || entries.length > MAX_FILES) {
    throw new RequestError(400, "Invalid artifact file count");
  }
  const decoded = new Map<string, Buffer>();
  let total = 0;
  for (const [path, value] of entries) {
    validatePath(path);
    if (typeof value !== "string" || value.length > Math.ceil(MAX_FILE_BYTES / 3) * 4 ||
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
      throw new RequestError(400, "Invalid artifact content");
    }
    const bytes = Buffer.from(value, "base64");
    if (bytes.length > MAX_FILE_BYTES || bytes.toString("base64") !== value) {
      throw new RequestError(400, "Invalid artifact content");
    }
    total += bytes.length;
    if (total > MAX_ARTIFACT_BYTES) throw new RequestError(400, "Artifact exceeds size limit");
    decoded.set(path, bytes);
  }
  if (!decoded.has(entry)) throw new RequestError(400, "Artifact entry is missing");
  for (const path of decoded.keys()) {
    const segments = path.split("/");
    for (let i = 1; i < segments.length; i++) {
      if (decoded.has(segments.slice(0, i).join("/"))) {
        throw new RequestError(400, "Artifact file conflicts with a directory");
      }
    }
  }
  return { entry, files: decoded };
}

function digestArtifact(artifact: { entry: string; files: Map<string, Buffer> }): string {
  const hash = createHash("sha256").update("biomancy.artifact/v1\0");
  const frame = (bytes: Uint8Array) => {
    const length = Buffer.alloc(8);
    length.writeBigUInt64BE(BigInt(bytes.length));
    hash.update(length).update(bytes);
  };
  frame(Buffer.from(artifact.entry, "utf8"));
  const names = [...artifact.files.keys()].sort();
  const count = Buffer.alloc(8);
  count.writeBigUInt64BE(BigInt(names.length));
  hash.update(count);
  for (const name of names) {
    frame(Buffer.from(name, "utf8"));
    frame(artifact.files.get(name)!);
  }
  return `sha256:${hash.digest("hex")}`;
}

/** Hashes the entry, ordered relative paths, and decoded bytes using length-delimited SHA-256. */
export function artifactId(entry: string, files: ArtifactFiles): string {
  return digestArtifact(decodeFiles(entry, files));
}

async function verifyPrepared(candidate: Prepared, expectedDigest: string): Promise<void> {
  const rootStat = await lstat(candidate.root);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error("Invalid artifact root");
  const expected = new Set(candidate.names);
  const expectedDirectories = new Set<string>();
  for (const path of candidate.names) {
    const segments = path.split("/");
    for (let i = 1; i < segments.length; i++) expectedDirectories.add(segments.slice(0, i).join("/"));
  }
  const files = new Map<string, Buffer>();
  let entries = 0;
  let bytes = 0;
  async function walk(directory: string, prefix: string): Promise<void> {
    for (const name of await readdir(directory)) {
      if (++entries > MAX_FILES * 32) throw new Error("Too many entries");
      const relative = prefix ? `${prefix}/${name}` : name;
      const path = join(directory, name);
      const stat = await lstat(path);
      if (stat.isSymbolicLink()) throw new Error("Symbolic link in artifact");
      if (stat.isDirectory() && expectedDirectories.has(relative)) {
        await walk(path, relative);
      } else if (stat.isFile() && expected.has(relative) && stat.size <= MAX_FILE_BYTES) {
        const contents = await readFile(path);
        bytes += contents.length;
        if (bytes > MAX_ARTIFACT_BYTES) throw new Error("Artifact too large");
        files.set(relative, contents);
      } else {
        throw new Error("Unexpected artifact entry");
      }
    }
  }
  await walk(candidate.root, "");
  if (files.size !== expected.size || digestArtifact({ entry: candidate.entry, files }) !== expectedDigest) {
    throw new Error("Artifact content changed");
  }
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

async function readBody(request: Request, limit: number): Promise<Record<string, unknown>> {
  const contentLength = request.headers.get("content-length");
  if (contentLength !== null && (!/^\d+$/.test(contentLength) || Number(contentLength) > limit)) {
    throw new RequestError(413, "Request too large");
  }
  const reader = request.body?.getReader();
  if (!reader) throw new RequestError(400, "JSON body required");
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    size += next.value.length;
    if (size > limit) {
      await reader.cancel();
      throw new RequestError(413, "Request too large");
    }
    chunks.push(next.value);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new RequestError(400, "Invalid JSON");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new RequestError(400, "JSON object required");
  }
  return parsed as Record<string, unknown>;
}

/**
 * Run a portable Bun host. Management auth is bearer-token based. If mTLS is
 * enabled, the caller supplies and scopes its credentials and trust anchors;
 * target discovery, artifact retention, and isolation remain caller concerns.
 */
export async function startHost(options: HostOptions): Promise<{
  url: string;
  instanceId: string;
  stop: () => Promise<StopReport>;
  whenSettled: () => Promise<void>;
}> {
  const targetId = options.targetId;
  const token = options.token;
  const dataDir = options.dataDir;
  const hostname = options.hostname ?? "127.0.0.1";
  const port = options.port ?? 0;
  const loadTimeoutMs = options.loadTimeoutMs ?? 2_000;
  if (!targetId || !token || !dataDir ||
      !Number.isInteger(port) || port < 0 || port > 65535 ||
      !Number.isSafeInteger(loadTimeoutMs) || loadTimeoutMs < 1 || loadTimeoutMs > 300_000) {
    throw new Error("targetId, token, dataDir, a valid port and load timeout are required");
  }
  const beforeRequest = options.beforeRequest;
  if (beforeRequest !== undefined && typeof beforeRequest !== 'function') throw new Error('Invalid request guard');
  const guardCurrent = options.guardCurrent;
  if (guardCurrent !== undefined && typeof guardCurrent !== 'function') throw new Error('Invalid synchronous request guard');
  const identityEndpoint = options.identityEndpoint;
  if (identityEndpoint !== undefined && typeof identityEndpoint !== 'boolean') throw new Error('Invalid identity endpoint option');
  const requestedTls = options.tls;
  const pem = (value: unknown): Buffer => {
    if (!(typeof value === 'string' || Buffer.isBuffer(value))) throw new Error('Explicit mTLS certificate, key and client CA are required');
    const bytes = Buffer.from(value);
    if (!bytes.length || bytes.length > 1024 * 1024) throw new Error('Explicit mTLS certificate, key and client CA are required');
    return bytes;
  };
  const tls = requestedTls === undefined ? undefined : {
    cert: pem(requestedTls?.cert), key: pem(requestedTls?.key), ca: pem(requestedTls?.ca),
    requestCert: true, rejectUnauthorized: true,
  };
  // Bun 1.3.10 can intermittently admit untrusted client certificates.
  // Require Bun >= 1.3.14 as a minimum compatibility gate for mTLS.
  const bunParts = Bun.version.split('.').map((part) => Number.parseInt(part, 10) || 0);
  const supportsMtls =
    bunParts[0] > 1 || (bunParts[0] === 1 && (bunParts[1] > 3 || (bunParts[1] === 3 && bunParts[2] >= 14)));
  if (tls && !supportsMtls) throw new Error('mTLS requires Bun >= 1.3.14');
  if (identityEndpoint === true && (!tls || !beforeRequest || !guardCurrent)) {
    throw new Error('Identity endpoint requires mTLS and live identity guards');
  }
  const instanceId = randomUUID();
  const expectedAuthorization = createHash("sha256").update(`Bearer ${token}`).digest();
  const instanceRoot = join(dataDir, `boot-${instanceId}`);
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  // Never reuse a prior boot's files if an identifier is repeated.
  await mkdir(instanceRoot, { mode: 0o700 });
  const active = new Map<string, MemberSlot<Active, Prepared>>();
  const prepared = new Map<string, Prepared>();
  const operations = new Map<string, OperationReceipt>();
  const unsettledLoads = new Set<Promise<void>>();
  const unsettledRequests = new Set<Promise<void>>();
  let stopping = false;
  let listenerStopState: "not-requested" | "pending" | "stopped" | "failed" = "not-requested";
  let listenerStopSettlement: Promise<void> = Promise.resolve();
  let operationTail: Promise<void> = Promise.resolve();
  let stopReportGrace: Promise<void> = Promise.resolve();

  const assertRunning = () => {
    if (stopping) throw new RequestError(503, "Host is stopping");
  };
  const assertCurrent = () => {
    assertRunning();
    if (guardCurrent) {
      let current: unknown;
      try { current = guardCurrent(); }
      catch { throw new RequestError(503, "Host identity is unavailable or changed"); }
      if (current !== true) {
        if (current instanceof Promise) void current.catch(() => {});
        throw new RequestError(503, "Host identity is unavailable or changed");
      }
    }
    assertRunning();
  };
  const ensureRequestReady = async () => {
    assertCurrent();
    if (beforeRequest) {
      try { await beforeRequest(); }
      catch { throw new RequestError(503, "Host identity is unavailable or changed"); }
    }
    assertCurrent();
  };

  const serialized = async <T>(operation: () => Promise<T>): Promise<T> => {
    const prior = operationTail;
    let finish!: () => void;
    operationTail = new Promise<void>((resolve) => { finish = resolve; });
    await prior;
    try {
      return await operation();
    } finally {
      finish();
    }
  };
  const key = (name: string, digest: string) => `${name}\0${digest}`;
  const checkTarget = (body: Record<string, unknown>) => {
    if (body.targetId !== targetId || body.instanceId !== instanceId) {
      throw new RequestError(409, "Target or instance does not match");
    }
  };
  const invoke = async (name: string, input: unknown, depth: number): Promise<unknown> => {
    validateComponent(name);
    if (depth > 32) throw new RequestError(422, "Component call depth exceeded");
    const lease = active.get(name)?.acquire();
    if (!lease) throw new RequestError(404, "Component is not active");
    try {
      return await lease.snapshot.handler.implementation(input, { call: (next, value) => invoke(next, value, depth + 1) });
    } finally {
      lease.release();
    }
  };

  const server = Bun.serve({
    hostname,
    port,
    ...(tls ? { tls } : {}),
    async fetch(request) {
      let finishRequest!: () => void;
      const requestDone = new Promise<void>((resolve) => { finishRequest = resolve; });
      unsettledRequests.add(requestDone);
      try {
        await ensureRequestReady();
        assertCurrent();
        const url = new URL(request.url);
        const path = url.pathname;
        if (identityEndpoint === true && path === "/v1/identity" && request.method === "GET" && !url.search) {
          return json({ targetId, instanceId });
        }
        if (path.startsWith("/v1/")) {
          const supplied = request.headers.get("authorization") ?? "";
          const digest = createHash("sha256").update(supplied.slice(0, 8192)).digest();
          if (supplied.length > 8192 || !timingSafeEqual(expectedAuthorization, digest)) {
            throw new RequestError(401, "Unauthorized");
          }
          if (path === "/v1/status" && request.method === "GET") {
            return json({
              protocolVersion: HOST_PROTOCOL,
              targetId,
              instanceId,
              components: Object.fromEntries([...active].map(([name, slot]) => {
                const binding = slot.snapshot()!.handler;
                return [name, {
                  artifactId: binding.artifactId,
                  runtimeId: binding.runtimeId,
                  activationCount: binding.activationCount,
                  generation: binding.generation,
                  interfaceVersion: binding.interfaceVersion,
                }];
              })),
            });
          }
          if (path === "/v1/prepare" && request.method === "POST") {
            const body = await readBody(request, MAX_REQUEST_BYTES);
            checkTarget(body);
            validateComponent(body.component);
            const name = body.component;
            const artifact = decodeFiles(body.entry, body.files);
            const digest = digestArtifact(artifact);
            if (body.artifactId !== digest) throw new RequestError(400, "Artifact digest mismatch");
            return await serialized(async () => {
              await ensureRequestReady();
              assertCurrent();
              const existing = prepared.get(key(name, digest));
              if (!existing) {
                const componentRoot = join(instanceRoot, name);
                const destination = join(componentRoot, digest.slice("sha256:".length));
                const staging = join(componentRoot, `stage-${randomUUID()}`);
                await mkdir(componentRoot, { recursive: true, mode: 0o700 });
                // Cleanup below is allowed only for a directory this call created.
                await mkdir(staging, { mode: 0o700 });
                try {
                  for (const [path, bytes] of artifact.files) {
                    const destinationFile = join(staging, ...path.split("/"));
                    await mkdir(dirname(destinationFile), { recursive: true, mode: 0o700 });
                    await writeFile(destinationFile, bytes, { flag: "wx", mode: 0o400 });
                  }
                  await ensureRequestReady();
                  assertCurrent();
                  await rename(staging, destination);
                } catch (error) {
                  await rm(staging, { recursive: true, force: true });
                  throw error;
                }
                prepared.set(key(name, digest), { entry: artifact.entry, root: destination, names: [...artifact.files.keys()] });
              }
              return json({ targetId, instanceId, component: name, artifactId: digest, prepared: true });
            });
          }
          if (path === "/v1/activate" && request.method === "POST") {
            const body = await readBody(request, MAX_REQUEST_BYTES);
            checkTarget(body);
            validateComponent(body.component);
            const name = body.component;
            if (typeof body.artifactId !== "string" || !/^sha256:[a-f0-9]{64}$/.test(body.artifactId) ||
                !(body.expectedArtifactId === null || (typeof body.expectedArtifactId === "string" && /^sha256:[a-f0-9]{64}$/.test(body.expectedArtifactId))) ||
                !Number.isSafeInteger(body.expectedGeneration) || (body.expectedGeneration as number) < 0 ||
                typeof body.operationId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(body.operationId)) {
              throw new RequestError(400, "Invalid activation request");
            }
            const digest = body.artifactId;
            const expected = body.expectedArtifactId as string | null;
            const expectedGeneration = body.expectedGeneration as number;
            const operationId = body.operationId;
            const requestIdentity = JSON.stringify([name, digest, expected, expectedGeneration]);
            return await serialized(async () => {
              await ensureRequestReady();
              assertCurrent();
              const prior = active.get(name)?.snapshot()?.handler;
              const current = prior?.artifactId ?? null;
              const generation = prior?.generation ?? 0;
              let receipt = operations.get(operationId);
              if (receipt && receipt.request !== requestIdentity) throw new RequestError(409, "Reused operation identity");
              if (receipt && receipt.generation !== null) {
                if (receipt.component !== name || receipt.artifactId !== current || receipt.generation !== generation) throw new RequestError(409, "Stale operation");
                return json({ targetId, instanceId, component: name, artifactId: digest, generation, operationId, duplicate: true });
              }
              if (!receipt) {
                if (operations.size >= MAX_OPERATION_RECEIPTS) throw new RequestError(429, "Host operation receipt limit reached");
                receipt = { request: requestIdentity, component: name, artifactId: digest, generation: null };
                operations.set(operationId, receipt);
              }
              if (current !== expected || generation !== expectedGeneration) throw new RequestError(409, "Stale component binding");
              if (current === digest) {
                receipt.generation = generation;
                return json({ targetId, instanceId, component: name, artifactId: digest, generation, operationId, duplicate: true });
              }
              const candidate = prepared.get(key(name, digest));
              if (!candidate) throw new RequestError(404, "Artifact not prepared for component");
              const nextGeneration = generation + 1;
              const load = async (closure: Prepared): Promise<Active> => {
                let module: Record<string, unknown>;
                try {
                  await verifyPrepared(closure, digest);
                  await ensureRequestReady();
                  assertCurrent();
                  let finishLoad!: () => void;
                  const loadDone = new Promise<void>((resolve) => { finishLoad = resolve; });
                  unsettledLoads.add(loadDone);
                  const loaded = import(pathToFileURL(join(closure.root, ...closure.entry.split("/"))).href)
                    .then((value) => ({ value }), (error) => ({ error }))
                    .finally(() => { unsettledLoads.delete(loadDone); finishLoad(); });
                  let timer: ReturnType<typeof setTimeout> | undefined;
                  const timeout = new Promise<never>((_, reject) => {
                    timer = setTimeout(() => reject(new RequestError(504, "Component load timed out")), loadTimeoutMs);
                  });
                  let result: Awaited<typeof loaded>;
                  try {
                    result = await Promise.race([loaded, timeout]);
                  } finally {
                    if (timer) clearTimeout(timer);
                  }
                  if ("error" in result) throw result.error;
                  module = result.value;
                  if (module.interfaceVersion !== COMPONENT_INTERFACE || typeof module.default !== "function") {
                    throw new Error("Unsupported component interface");
                  }
                } catch (error) {
                  if (error instanceof RequestError) throw error;
                  throw new RequestError(422, "Component could not be loaded or has an unsupported interface");
                }
                await ensureRequestReady();
                assertCurrent();
                return {
                  artifactId: digest,
                  runtimeId: randomUUID(),
                  activationCount: (prior?.activationCount ?? 0) + 1,
                  generation: nextGeneration,
                  interfaceVersion: COMPONENT_INTERFACE,
                  implementation: module.default as ComponentFunction,
                };
              };
              const slot = active.get(name);
              if (slot) {
                const replacement = await slot.replace({
                  expected: { artifactId: current, generation },
                  candidate: { artifactId: digest, compatibilityId: COMPONENT_INTERFACE, dependencyClosure: candidate },
                  isCurrent: () => { assertCurrent(); return true; }, load,
                });
                if (replacement.kind !== 'replaced') throw new RequestError(409, "Stale component binding");
              } else {
                const handler = await load(candidate);
                assertCurrent();
                active.set(name, createMemberSlot<Active, Prepared>({ compatibilityId: COMPONENT_INTERFACE,
                  initial: { artifactId: digest, generation: nextGeneration, handler } }));
              }
              receipt.generation = nextGeneration;
              return json({ targetId, instanceId, component: name, artifactId: digest, generation: nextGeneration, operationId, duplicate: false });
            });
          }
          throw new RequestError(404, "Management route not found");
        }
        if (path.startsWith("/invoke/") && request.method === "POST") {
          const name = path.slice("/invoke/".length);
          const body = await readBody(request, MAX_INVOKE_BYTES);
          await ensureRequestReady();
          assertCurrent();
          return json({ result: await invoke(name, body.input, 0) });
        }
        throw new RequestError(404, "Route not found");
      } catch (error) {
        return error instanceof RequestError
          ? json({ error: error.message }, error.status)
          : json({ error: "Host operation failed" }, 500);
      } finally {
        unsettledRequests.delete(requestDone);
        finishRequest();
      }
    },
  });
  const address = hostname.includes(":") ? `[${hostname}]` : hostname;
  return {
    url: `${tls ? 'https' : 'http'}://${address}:${server.port}`,
    instanceId,
    async stop() {
      if (!stopping) {
        stopping = true;
        listenerStopState = "pending";
        let timer: ReturnType<typeof setTimeout> | undefined;
        const deadline = new Promise<void>((resolve) => { timer = setTimeout(resolve, STOP_REPORT_GRACE_MS); });
        stopReportGrace = Promise.race([operationTail, deadline]).finally(() => { if (timer) clearTimeout(timer); });
        try {
          listenerStopSettlement = Promise.resolve(server.stop(true)).then(
            () => { listenerStopState = "stopped"; },
            () => { listenerStopState = "failed"; },
          );
        } catch {
          listenerStopState = "failed";
        }
      }
      await stopReportGrace;
      return {
        listenerStopRequested: true,
        listenerStopped: listenerStopState === "stopped",
        listenerStopFailed: listenerStopState === "failed",
        unsettledLoads: unsettledLoads.size,
        unsettledRequests: unsettledRequests.size,
        trackedWorkSettled: listenerStopState === "stopped" && unsettledLoads.size === 0 && unsettledRequests.size === 0,
      };
    },
    async whenSettled() {
      if (!stopping) throw new Error("Stop must be requested before waiting for settlement");
      for (;;) {
        const tail = operationTail;
        await Promise.all([tail, listenerStopSettlement, ...unsettledLoads, ...unsettledRequests]);
        if (listenerStopState === "failed") throw new Error("Listener stop failed");
        if (tail === operationTail && listenerStopState === "stopped" && unsettledLoads.size === 0 && unsettledRequests.size === 0) return;
      }
    },
  };
}
