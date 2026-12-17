import { startHost } from "../src/runtime/host";
import { createInterface } from "node:readline";

const host = await startHost({
  targetId: "test-target",
  token: "test-only-secret",
  dataDir: process.env.BIOMANCY_TEST_DATA_DIR!,
  port: 0,
  loadTimeoutMs: 150,
});
console.log(JSON.stringify({ url: host.url, instanceId: host.instanceId, pid: process.pid }));

const commands = createInterface({ input: process.stdin, terminal: false });
commands.on("line", async (line) => {
  if (line === "stop") console.log(JSON.stringify({ type: "stop", ...(await host.stop()) }));
  if (line === "whenSettled") {
    await host.whenSettled();
    console.log(JSON.stringify({ type: "settled" }));
  }
  if (line === "checkSettled") {
    const settled = await Promise.race([host.whenSettled().then(() => true), Bun.sleep(30).then(() => false)]);
    console.log(JSON.stringify({ type: "checkSettled", settled }));
  }
});
