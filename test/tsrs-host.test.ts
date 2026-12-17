import { afterAll, beforeAll, expect, test } from "bun:test";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { buildComponent } from "../src/compiler.ts";
import { artifactId } from "../src/runtime/host.ts";

const tsrs = process.env.BIOMANCY_TSRS;
const token = "test-only-secret";
const targetId = "test-target";
let root: string;
let project: string;
let host: { url: string; instanceId: string; pid: number };
let child: ReturnType<typeof Bun.spawn>;

async function request(path: string, body?: unknown) {
  const response = await fetch(host.url + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(`Host returned ${response.status}: ${JSON.stringify(data)}`);
  return data as any;
}

beforeAll(async () => {
  if (!tsrs) throw new Error("SETUP: BIOMANCY_TSRS must point to the pinned native compiler");
  root = await mkdtemp(join(tmpdir(), "biomancy-tsrs-host-"));
  project = join(root, "project");
  await cp(join(import.meta.dir, "journey", "fixture"), project, { recursive: true });
  child = Bun.spawn([process.execPath, join(import.meta.dir, "host-process.ts")], {
    env: { ...process.env, BIOMANCY_TEST_DATA_DIR: join(root, "host") },
    stdout: "pipe", stderr: "pipe",
  });
  const first = await child.stdout.getReader().read();
  if (first.done) throw new Error(`Host failed to start: ${await new Response(child.stderr).text()}`);
  host = JSON.parse(new TextDecoder().decode(first.value).trim());
});

afterAll(async () => {
  if (child && child.exitCode === null) child.kill();
  if (child) await child.exited;
  if (root) await rm(root, { recursive: true, force: true });
});

test("tsrs JavaScript updates one component in a separate live host", async () => {
  async function build(entry: string) {
    return buildComponent({ projectDir: project, entry, compilerPath: tsrs!, workDir: root });
  }
  async function activate(component: string, built: Awaited<ReturnType<typeof build>>, prior: any) {
    const files = { ...built.files, ...built.declarations };
    const digest = artifactId(built.entry, files);
    await request("/v1/prepare", { targetId, instanceId: host.instanceId, component, artifactId: digest, entry: built.entry, files });
    const reply = await request("/v1/activate", {
      targetId, instanceId: host.instanceId, component, artifactId: digest,
      expectedArtifactId: prior?.artifactId ?? null, expectedGeneration: prior?.generation ?? 0,
      operationId: randomUUID(),
    });
    expect(reply.artifactId).toBe(digest);
    return digest;
  }
  const catalog = await build("src/catalog.ts");
  const inventory = await build("src/inventory.ts");
  expect(catalog.compiler.version).toContain("tsrs 0.18.0");
  expect(Object.keys(catalog.files)).toContain("src/greeting.js");
  expect(Object.keys(catalog.files)).toContain("src/greeting.js.map");
  const firstCatalog = await activate("catalog", catalog, null);
  const firstInventory = await activate("inventory", inventory, null);
  const before = await request("/v1/status");
  const old = await request("/invoke/catalog", { input: { sku: "A-1" } });
  expect(old.result).toEqual({ message: "hello from version one", inventory: { sku: "A-1", available: 7 } });
  const helper = join(project, "src", "greeting.ts");
  expect(await readFile(helper, "utf8")).toContain("version one");
  await writeFile(helper, "export function greeting(): string { return 'hello from version two'; }\n");
  const rebuilt = await build("src/catalog.ts");
  const secondCatalog = await activate("catalog", rebuilt, before.components.catalog);
  const now = await request("/v1/status");
  const changed = await request("/invoke/catalog", { input: { sku: "A-1" } });
  expect(changed.result).toEqual({ message: "hello from version two", inventory: { sku: "A-1", available: 7 } });
  expect(secondCatalog).not.toBe(firstCatalog);
  expect(now.instanceId).toBe(before.instanceId);
  expect(now.components.inventory).toEqual(before.components.inventory);
  expect(now.components.inventory.artifactId).toBe(firstInventory);
  expect(child.exitCode).toBeNull();
  console.log(JSON.stringify({ scope: "manual-tsrs-to-separate-host-intermediate", pid: host.pid,
    instanceId: host.instanceId, compiler: catalog.compiler, firstCatalog, secondCatalog, inventory: firstInventory }));
}, 15000);
