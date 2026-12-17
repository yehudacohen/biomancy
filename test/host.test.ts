import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { artifactId } from "../src/runtime/host";

const token = "test-only-secret";
const targetId = "test-target";
const component = (text: string) => Buffer.from(text).toString("base64");
const caller = {
  "index.js": component(`export const interfaceVersion = "biomancy.component/v1";
export default async function(input, context) { return "caller:" + await context.call("worker", input); }`),
};
const worker = (message: string) => ({
  "index.js": component(`import { message } from "./helper.js";
export const interfaceVersion = "biomancy.component/v1";
export default async function(input) { return message + ":" + input; }
//# sourceMappingURL=index.js.map`),
  "index.js.map": component(JSON.stringify({ version: 3, file: "index.js", sources: ["index.ts"], names: [], mappings: "" })),
  "helper.js": component(`export const message = ${JSON.stringify(message)};`),
});

let host: { url: string; instanceId: string; pid: number };
let child: Bun.PipedSubprocess;
let dataDir: string;
let stdoutReader: ReadableStreamDefaultReader<Uint8Array>;
let stdoutBuffer = "";

async function nextHostLine() {
  while (!stdoutBuffer.includes("\n")) {
    const chunk = await stdoutReader.read();
    if (chunk.done) throw new Error(`Host exited before reporting: ${await new Response(child.stderr).text()}`);
    stdoutBuffer += new TextDecoder().decode(chunk.value);
  }
  const end = stdoutBuffer.indexOf("\n");
  const line = stdoutBuffer.slice(0, end);
  stdoutBuffer = stdoutBuffer.slice(end + 1);
  return JSON.parse(line);
}

async function launchHost() {
  child = Bun.spawn([process.execPath, join(import.meta.dir, "host-process.ts")], {
    env: { ...process.env, BIOMANCY_TEST_DATA_DIR: dataDir },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  stdoutBuffer = "";
  stdoutReader = child.stdout.getReader();
  host = await nextHostLine();
}

async function request(path: string, options: { method?: string; body?: unknown; token?: string } = {}) {
  const response = await fetch(host.url + path, {
    method: options.method ?? "GET",
    headers: {
      authorization: `Bearer ${options.token ?? token}`,
      ...(options.body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  return { response, body: await response.json() };
}

async function prepare(name: string, files: Record<string, string>, entry = "index.js") {
  const digest = artifactId(entry, files);
  const result = await request("/v1/prepare", {
    method: "POST",
    body: { targetId, instanceId: host.instanceId, component: name, artifactId: digest, entry, files },
  });
  return { digest, ...result };
}

async function activate(name: string, digest: string, expected: string | null, expectedGeneration: number, operationId = crypto.randomUUID()) {
  return request("/v1/activate", {
    method: "POST",
    body: { targetId, instanceId: host.instanceId, component: name, artifactId: digest, expectedArtifactId: expected, expectedGeneration, operationId },
  });
}

describe("portable real Bun host", () => {
  beforeAll(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "biomancy-host-test-"));
    await launchHost();
  });

  afterAll(async () => {
    if (child && child.exitCode === null) child.kill();
    if (child) await child.exited;
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  });

  test("updates one live component and protects the management boundary", async () => {
    const unauthorized = await request("/v1/status", { token: "wrong" });
    expect(unauthorized.response.status).toBe(401);
    expect((await request("/v1/prepare", { method: "POST", token: "wrong", body: {} })).response.status).toBe(401);
    expect((await request("/v1/activate", { method: "POST", body: {
      targetId, instanceId: host.instanceId, component: "worker", artifactId: "sha256:" + "0".repeat(64), expectedArtifactId: null,
    } })).response.status).toBe(400);
    const firstFiles = worker("old");
    expect(artifactId("index.js", firstFiles)).toBe(artifactId("index.js", { "helper.js": firstFiles["helper.js"], "index.js.map": firstFiles["index.js.map"], "index.js": firstFiles["index.js"] }));

    const initialWorker = await prepare("worker", worker("old"));
    expect(initialWorker.response.status).toBe(200);
    expect((await activate("worker", initialWorker.digest, null, 0)).response.status).toBe(200);
    const initialCaller = await prepare("caller", caller);
    expect(initialCaller.response.status).toBe(200);
    expect((await activate("caller", initialCaller.digest, null, 0)).response.status).toBe(200);

    const invokeOld = await request("/invoke/caller", { method: "POST", body: { input: "hello" } });
    expect(invokeOld.body.result).toBe("caller:old:hello");
    const before = (await request("/v1/status")).body;
    expect(before.protocolVersion).toBe("biomancy.host/v2");
    expect(before.components.worker.generation).toBe(1);

    const changedWorker = await prepare("worker", worker("new"));
    expect(changedWorker.digest).not.toBe(initialWorker.digest);
    const changedOperation = crypto.randomUUID();
    expect((await activate("worker", changedWorker.digest, initialWorker.digest, 1, changedOperation)).response.status).toBe(200);
    const invokeNew = await request("/invoke/caller", { method: "POST", body: { input: "hello" } });
    expect(invokeNew.body.result).toBe("caller:new:hello");
    const after = (await request("/v1/status")).body;
    expect(after.instanceId).toBe(before.instanceId);
    expect(child.exitCode).toBeNull();
    expect(after.components.caller).toEqual(before.components.caller);
    expect(after.components.worker.activationCount).toBe(before.components.worker.activationCount + 1);
    expect(after.components.worker.runtimeId).not.toBe(before.components.worker.runtimeId);

    const duplicate = await activate("worker", changedWorker.digest, initialWorker.digest, 1, changedOperation);
    expect(duplicate.response.status).toBe(200);
    expect((await request("/v1/status")).body.components.worker.activationCount).toBe(after.components.worker.activationCount);
    expect((await activate("worker", initialWorker.digest, null, 0)).response.status).toBe(409);
    expect((await activate("worker", initialWorker.digest, changedWorker.digest, 2, changedOperation)).response.status).toBe(409);
    expect((await activate("worker", initialWorker.digest, changedWorker.digest, 2)).response.status).toBe(200);
    expect((await activate("worker", changedWorker.digest, initialWorker.digest, 3)).response.status).toBe(200);
    expect((await activate("worker", changedWorker.digest, initialWorker.digest, 1, changedOperation)).response.status).toBe(409);
    expect((await request("/v1/status")).body.components.worker.generation).toBe(4);
    expect((await request("/v1/activate", { method: "POST", token: "wrong", body: {
      targetId, instanceId: host.instanceId, component: "worker", artifactId: initialWorker.digest, expectedArtifactId: changedWorker.digest,
    } })).response.status).toBe(401);

    const malformed = await request("/v1/prepare", { method: "POST", body: {
      targetId, instanceId: host.instanceId, component: "worker", artifactId: changedWorker.digest,
      entry: "index.js", files: { "../escape.js": component("no") },
    } });
    expect(malformed.response.status).toBe(400);
    const broken = await prepare("worker", { "index.js": component("this is not valid JavaScript ! !") });
    expect(broken.response.status).toBe(200);
    expect((await activate("worker", broken.digest, changedWorker.digest, 4)).response.status).toBe(422);
    expect((await request("/invoke/caller", { method: "POST", body: { input: "hello" } })).body.result).toBe("caller:new:hello");
    expect((await request("/v1/status")).body.components.worker.artifactId).toBe(changedWorker.digest);

    const incompatible = await prepare("worker", { "index.js": component(`export const interfaceVersion = "other/v2"; export default async () => 1;`) });
    expect((await activate("worker", incompatible.digest, changedWorker.digest, 4)).response.status).toBe(422);

    const tampered = await prepare("worker", worker("tampered"));
    const helperPath = join(dataDir, `boot-${host.instanceId}`, "worker", tampered.digest.slice("sha256:".length), "helper.js");
    await chmod(helperPath, 0o600);
    await writeFile(helperPath, "export const message = 'different';");
    expect((await activate("worker", tampered.digest, changedWorker.digest, 4)).response.status).toBe(422);
    expect((await request("/invoke/caller", { method: "POST", body: { input: "hello" } })).body.result).toBe("caller:new:hello");

    const first = await prepare("worker", worker("candidate-a"));
    const second = await prepare("worker", worker("candidate-b"));
    const concurrent = await Promise.all([
      activate("worker", first.digest, changedWorker.digest, 4),
      activate("worker", second.digest, changedWorker.digest, 4),
    ]);
    expect(concurrent.map((result) => result.response.status).sort()).toEqual([200, 409]);

    const previousInstance = host.instanceId;
    child.kill();
    await child.exited;
    await launchHost();
    const recreated = (await request("/v1/status")).body;
    expect(recreated.instanceId).not.toBe(previousInstance);
    expect(recreated.components).toEqual({});
    expect((await request("/v1/prepare", { method: "POST", body: {
      targetId, instanceId: previousInstance, component: "worker", artifactId: changedWorker.digest,
      entry: "index.js", files: worker("new"),
    } })).response.status).toBe(409);
    const restoredWorker = await prepare("worker", worker("new"));
    expect(restoredWorker.digest).toBe(changedWorker.digest);
    expect((await activate("worker", restoredWorker.digest, null, 0)).response.status).toBe(200);
    const restoredCaller = await prepare("caller", caller);
    expect((await activate("caller", restoredCaller.digest, null, 0)).response.status).toBe(200);
    expect((await request("/invoke/caller", { method: "POST", body: { input: "hello" } })).body.result).toBe("caller:new:hello");
  });

  test("fences timed-out imports and reports custody on stop", async () => {
    const never = await prepare("never", { "index.js": component(`await new Promise(() => {});
export const interfaceVersion = "biomancy.component/v1";
export default async () => "never";`) });
    const neverResult = await activate("never", never.digest, null, 0);
    expect(neverResult.response.status).toBe(504);

    const independent = await prepare("independent", { "index.js": component(`export const interfaceVersion = "biomancy.component/v1";
export default async () => "serving";`) });
    expect((await activate("independent", independent.digest, null, 0)).response.status).toBe(200);
    expect((await request("/invoke/independent", { method: "POST", body: { input: null } })).body.result).toBe("serving");

    const late = await prepare("late", { "index.js": component(`await new Promise((resolve) => setTimeout(resolve, 300));
export const interfaceVersion = "biomancy.component/v1";
export default async () => "late";`) });
    const timedOutOperation = crypto.randomUUID();
    expect((await activate("late", late.digest, null, 0, timedOutOperation)).response.status).toBe(504);
    expect((await activate("independent", independent.digest, independent.digest, 1, timedOutOperation)).response.status).toBe(409);
    await Bun.sleep(250);
    const observed = (await request("/v1/status")).body;
    expect(observed.components.late).toBeUndefined();
    expect(observed.components.never).toBeUndefined();
    expect(observed.components.independent.generation).toBe(1);
    expect((await activate("late", late.digest, null, 0, timedOutOperation)).response.status).toBe(200);

    const duringStop = await prepare("during-stop", { "index.js": component(`await new Promise((resolve) => setTimeout(resolve, 350));
export const interfaceVersion = "biomancy.component/v1"; export default async () => "not-activated";`) });
    const interrupted = activate("during-stop", duringStop.digest, null, 0).catch(() => null);
    await Bun.sleep(50);
    child.stdin.write("stop\n");
    child.stdin.flush();
    const stopped = await nextHostLine();
    await interrupted;
    expect(stopped.type).toBe("stop");
    expect(stopped.listenerStopRequested).toBe(true);
    expect(stopped.listenerStopFailed).toBe(false);
    expect(stopped.unsettledLoads).toBe(2);
    expect(stopped.trackedWorkSettled).toBe(false);
    await Bun.sleep(250);
    child.stdin.write("stop\n");
    child.stdin.flush();
    expect((await nextHostLine()).unsettledLoads).toBe(1);
    child.stdin.write("checkSettled\n");
    child.stdin.flush();
    expect((await nextHostLine()).settled).toBe(false);
    // The parent retains the host directory until the owned process actually exits.
    child.kill();
    await child.exited;

    await launchHost();
    const waiting = await prepare("waiting", { "index.js": component(`export const interfaceVersion = "biomancy.component/v1";
export default async () => new Promise(() => {});`) });
    expect((await activate("waiting", waiting.digest, null, 0)).response.status).toBe(200);
    const waitingCall = request("/invoke/waiting", { method: "POST", body: { input: null } }).catch(() => null);
    await Bun.sleep(50);
    child.stdin.write("stop\n");
    child.stdin.flush();
    const waitingStop = await nextHostLine();
    expect(waitingStop.listenerStopRequested).toBe(true);
    expect(waitingStop.unsettledLoads).toBe(0);
    expect(waitingStop.unsettledRequests).toBe(1);
    expect(waitingStop.trackedWorkSettled).toBe(false);
    child.kill();
    await child.exited;
    await waitingCall;

    await launchHost();
    child.stdin.write("stop\n");
    child.stdin.flush();
    const cleanStop = await nextHostLine();
    expect(cleanStop.listenerStopRequested).toBe(true);
    expect(cleanStop.unsettledLoads).toBe(0);
    expect(cleanStop.unsettledRequests).toBe(0);
    child.stdin.write("whenSettled\n");
    child.stdin.flush();
    expect((await nextHostLine()).type).toBe("settled");
    child.stdin.write("stop\n");
    child.stdin.flush();
    const fullySettled = await nextHostLine();
    expect(fullySettled.listenerStopped).toBe(true);
    expect(fullySettled.trackedWorkSettled).toBe(true);
  });
});
