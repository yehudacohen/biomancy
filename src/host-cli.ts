import { startHost } from "./runtime/host.ts";

const token = process.env.BIOMANCY_UPDATE_TOKEN;
const targetId = process.env.BIOMANCY_TARGET_ID;
const dataDir = process.env.BIOMANCY_HOST_DATA_DIR;
const port = Number(process.env.BIOMANCY_HOST_PORT ?? "0");
if (!token || token.length < 16 || !targetId || !dataDir || !Number.isInteger(port) || port < 0 || port > 65535) {
  throw new Error("Set BIOMANCY_UPDATE_TOKEN (at least 16 characters), BIOMANCY_TARGET_ID, BIOMANCY_HOST_DATA_DIR and an optional valid BIOMANCY_HOST_PORT");
}

// Loopback-only development host. Remote targets need a separately secured
// transport and an explicitly configured runtime boundary.
const host = await startHost({ targetId, token, dataDir, hostname: "127.0.0.1", port });
console.log(JSON.stringify({ url: host.url, instanceId: host.instanceId, pid: process.pid, targetId }));
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  // A pending promise alone does not keep Bun alive. Keep the process alive
  // throughout stop and settlement, then report fresh state.
  const keepAlive = setInterval(() => {}, 60_000);
  try {
    const custody = await host.stop();
    console.error(JSON.stringify({ event: "host-stop", ...custody }));
    await host.whenSettled();
    const settled = await host.stop();
    if (!settled.listenerStopRequested || !settled.listenerStopped || settled.listenerStopFailed ||
        settled.unsettledLoads !== 0 || settled.unsettledRequests !== 0 || !settled.trackedWorkSettled) {
      throw new Error("Host stop did not settle");
    }
    console.error(JSON.stringify({ event: "host-settled", ...settled }));
  } finally { clearInterval(keepAlive); }
}
function signalStop() {
  void stop().catch(() => {
    console.error(JSON.stringify({ event: "host-stop-failed" }));
    process.exitCode = 1;
  });
}
process.on("SIGINT", signalStop);
process.on("SIGTERM", signalStop);
