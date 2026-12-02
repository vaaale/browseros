// What one request leaves on the base server's heap, measured after full GCs
// (the next dev leak: React's dev async-debug tracking kept ~0.8 MB per page
// render on Next 16.2.9, react#36836; 11 KB on 16.4.2). Opens the inspector on the rig's
// next-server (SIGUSR1), warms the URL, then compares post-GC heap across N
// sequential requests.
//
//   npm run e2e:rig heap-report [url] [n]      (default: the page, 40)
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

async function nextServerPid() {
  const { stdout } = await exec("ps", ["-eo", "pid=,args="]);
  const line = stdout.split("\n").find((l) => l.trim().split(/\s+/)[1] === "next-server");
  if (!line) throw new Error("no next-server process — is the rig running in dev mode?");
  return Number(line.trim().split(/\s+/)[0]);
}

async function inspector(pid) {
  process.kill(pid, "SIGUSR1");
  for (let i = 0; i < 50; i++) {
    try {
      const [target] = await (await fetch("http://127.0.0.1:9229/json")).json();
      if (target) return target.webSocketDebuggerUrl;
    } catch (err) {
      if (err?.cause?.code !== "ECONNREFUSED") throw err;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`the inspector of ${pid} did not open on 127.0.0.1:9229`);
}

export async function heapReport(url, n) {
  const ws = new WebSocket(await inspector(await nextServerPid()));
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });
  let id = 0;
  const pending = new Map();
  ws.addEventListener("message", (e) => {
    const m = JSON.parse(e.data);
    if (!m.id || !pending.has(m.id)) return;
    pending.get(m.id)(m);
    pending.delete(m.id);
  });
  const send = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  const heap = async () => {
    await send("HeapProfiler.collectGarbage");
    await send("HeapProfiler.collectGarbage");
    return (await send("Runtime.getHeapUsage")).result.usedSize;
  };
  const get = async () => {
    const res = await fetch(url);
    await res.text();
    return res.status;
  };
  try {
    for (let i = 0; i < 10; i++) await get();
    const before = await heap();
    const t0 = Date.now();
    for (let i = 0; i < n; i++) await get();
    const ms = Date.now() - t0;
    await new Promise((r) => setTimeout(r, 3_000)); // background work settles
    const after = await heap();
    return { url, n, msPerRequest: ms / n, heapBeforeMB: before / 1e6, heapAfterMB: after / 1e6, retainedKBPerRequest: (after - before) / n / 1e3 };
  } finally {
    ws.close();
  }
}
