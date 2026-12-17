import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import { hashDirectory } from "alchemy/Command/Memo";
import { PlatformServices } from "alchemy/Util/PlatformServices";
import { declarationDigest } from "../src/compiler.ts";

test("loopback management credentials bypass an ambient proxy", async () => {
  const root = await mkdtemp(join(tmpdir(), "biomancy-proxy-test-"));
  const out = join(root, "out");
  await mkdir(out);
  const b64 = (value: string) => Buffer.from(value).toString("base64");
  const declarations = { "index.d.ts": b64("export default function run(): Promise<number>;") };
  await writeFile(join(out, "manifest.json"), JSON.stringify({
    schema: "biomancy.build/v1", component: "a", entry: "index.js",
    files: { "index.js": b64("export default async () => 1;") },
    declarations, interfaceDigest: declarationDigest("index.js", declarations),
  }));
  const buildHash = await Effect.runPromise(hashDirectory({ cwd: out, memo: { exclude: [], lockfile: false } })
    .pipe(Effect.provide(PlatformServices)));
  const props = { targetId: "fixture", programRevision: "one", components: { a: { directory: "out", buildHash } } };
  let targetHits = 0, proxyHits = 0, correctAuthorization = true;
  const target = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    targetHits++;
    correctAuthorization &&= request.headers.get("authorization") === "Bearer synthetic-test-token";
    return Response.json({ protocolVersion: "biomancy.host/v2", targetId: "fixture", instanceId: "fixture-boot", components: {} });
  } });
  const proxy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    proxyHits++;
    return new Response("proxy should not receive this", { status: 500 });
  } });
  try {
    const modulePath = join(import.meta.dir, "../src/direct-adapter.ts");
    const program = `import {createDirectAdapter} from ${JSON.stringify(modulePath)};
      const adapter = createDirectAdapter({endpoint:process.env.TEST_TARGET, token:process.env.TEST_TOKEN,
        projectDir:process.env.TEST_PROJECT, timeoutMs:1000});
      const prior = { targetId: "fixture", instanceId: "fixture-boot", components: {} };
      console.log(JSON.stringify({current:await adapter.isCurrent(JSON.parse(process.env.TEST_PROPS), prior)}));`;
    const proxyUrl = `http://127.0.0.1:${proxy.port}`;
    const child = Bun.spawn([process.execPath, "-e", program], {
      env: { ...process.env, TEST_TARGET: `http://127.0.0.1:${target.port}`,
        TEST_TOKEN: "synthetic-test-token", TEST_PROJECT: root, TEST_PROPS: JSON.stringify(props),
        HTTP_PROXY: proxyUrl, http_proxy: proxyUrl, ALL_PROXY: proxyUrl, all_proxy: proxyUrl,
        NO_PROXY: "", no_proxy: "", NODE_USE_ENV_PROXY: "1" },
      stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ exit, stderr }).toEqual({ exit: 0, stderr: "" });
    expect(JSON.parse(stdout)).toEqual({ current: false });
    expect(targetHits).toBe(1);
    expect(correctAuthorization).toBe(true);
    expect(proxyHits).toBe(0);
  } finally {
    await target.stop(true);
    await proxy.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}, 10000);
