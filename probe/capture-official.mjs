// Capture the exact wire request made by the official Argonaut CLI for one
// anonymous prompt, by pointing ARGONAUT_BASE_URL at this loopback proxy.
// Run: bun probe/capture-official.mjs
// Writes request/response summaries to /tmp/argo-official-capture.jsonl.
import { writeFileSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const UPSTREAM = "https://argoai.top";
const CLI = process.env.ARGO_CLI ?? "/tmp/argonaut-ref/src/cli.ts";
const log = [];

function redactedHeaders(headers) {
  const out = {};
  for (const [key, value] of Object.entries(headers)) {
    out[key] = /authorization|cookie|api-key|x-argonaut-device/i.test(key) ? "[redacted]" : value;
  }
  return out;
}

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  idleTimeout: 120,
  async fetch(request) {
    const url = new URL(request.url);
    const raw = request.method === "GET" || request.method === "HEAD" ? "" : await request.text();
    const headers = Object.fromEntries(request.headers.entries());
    const started = Date.now();
    const upstream = await fetch(`${UPSTREAM}${url.pathname}${url.search}`, {
      method: request.method,
      headers: { ...headers, host: new URL(UPSTREAM).host },
      body: raw === "" ? undefined : raw,
      redirect: "manual",
    });
    const entry = {
      path: url.pathname + url.search,
      method: request.method,
      requestHeaders: redactedHeaders(headers),
      requestBody: raw,
      status: upstream.status,
      responseHeaders: Object.fromEntries(upstream.headers.entries()),
      ms: Date.now() - started,
    };
    log.push(entry);
    writeFileSync("/tmp/argo-official-capture.jsonl", log.map((e) => JSON.stringify(e)).join("\n") + "\n", { mode: 0o600 });
    // Stream the response through unchanged.
    const outHeaders = new Headers(upstream.headers);
    outHeaders.delete("content-encoding");
    outHeaders.delete("content-length");
    return new Response(upstream.body, { status: upstream.status, headers: outHeaders });
  },
});

const root = mkdtempSync(join(tmpdir(), "argo-capture-"));
const work = join(root, "work");
await Bun.write(join(work, ".keep"), "");
const env = {
  ...process.env,
  HOME: join(root, "home"),
  ARGO_HOME: join(root, "home", "argo"),
  ARGONAUT_BASE_URL: `http://127.0.0.1:${server.port}`,
  ARGONAUT_NO_BROWSER: "1",
};
const proc = Bun.spawn([process.execPath, CLI, "run", "-p", "Reply with exactly OK", "-m", "argo/qwen4-35b-a3b-abliterated"], {
  cwd: work,
  env,
  stdout: "pipe",
  stderr: "pipe",
});
const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
const code = await proc.exited;
const devicePath = join(root, "home", "argo", "data", "device-id");
const deviceFile = await Bun.file(devicePath).text().catch(() => "");
server.stop(true);
rmSync(root, { recursive: true, force: true });

console.log(JSON.stringify({ exit: code, stdout: stdout.trim(), stderr: stderr.trim().slice(0, 300), hasDeviceFile: Boolean(deviceFile.trim()), requests: log.length }, null, 2));
for (const e of log) {
  console.log(`\n=== ${e.method} ${e.path} -> ${e.status} (${e.ms}ms)`);
  console.log("request headers key set:", Object.keys(e.requestHeaders).join(", "));
  console.log("argonaut headers:", JSON.stringify(Object.fromEntries(Object.entries(e.requestHeaders).filter(([k]) => k.startsWith("x-argonaut") || k === "authorization"))));
  console.log("request body bytes:", e.requestBody.length, "prefix:", e.requestBody.slice(0, 500));
  console.log("response content-type:", e.responseHeaders["content-type"], "body prefix ignored");
}
