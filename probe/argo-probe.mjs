// Empirical probe for the Argo (argonaut) anonymous provider contract.
// Run: bun probe/argo-probe.mjs [contract|models|devices|single]
// Each variation gets a fresh device unless it is testing the per-device lock.
import { createHash, createHmac, randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";

const SITE = process.env.ARGO_SITE ?? "https://argoai.top";
const VERSION = process.env.ARGO_VERSION ?? "0.3.1";
const SIGNING_KEY = "65dbe80da36a679e3b485dcad58885ac0974a25ea6409054";
const ANON_TOKEN = "argonaut-anon";
const FIXED_DEVICE = process.env.ARGO_DEVICE;
const BASELINE_MODEL = "qwen4-35b-a3b-abliterated";
const ANON_MODELS = [
  "qwen4-35b-a3b-abliterated",
  "gpt-6-astra",
  "aethos-symbiosis-v2",
  "aethos-palamedes",
  "aethos-cerberus",
];

const hex = (bytes = 16) => randomBytes(bytes).toString("hex");
const newDevice = () => hex(16);
const newSession = () => `ses_${Date.now().toString(16)}${hex(6)}`;
const sha256 = (text) => createHash("sha256").update(text).digest("hex");
export function requestSignature(ts, device, session, rawBody) {
  return createHmac("sha256", SIGNING_KEY)
    .update(`${ts}\n${device}\n${session}\n${sha256(rawBody)}`)
    .digest("hex");
}

function baseHeaders({ device, session, ts, sig, token = ANON_TOKEN, version = VERSION }) {
  const h = {
    "content-type": "application/json",
    accept: "application/json",
    "x-argonaut-device": device,
    "x-argonaut-version": version,
  };
  if (session !== undefined) h["x-argonaut-session"] = session;
  if (ts !== undefined) h["x-argonaut-ts"] = String(ts);
  if (sig !== undefined) h["x-argonaut-sig"] = sig;
  if (token !== undefined) h.authorization = `Bearer ${token}`;
  return h;
}

export function signHeaders(rawBody, { device, session, ts = Math.floor(Date.now() / 1000), token = ANON_TOKEN, version = VERSION } = {}) {
  const sig = requestSignature(ts, device, session, rawBody);
  return baseHeaders({ device, session, ts, sig, token, version });
}

const TOOL = {
  type: "function",
  function: {
    name: "noop",
    description: "A no-op tool used to satisfy the Argo request contract.",
    parameters: { type: "object", properties: {} },
  },
};

function chatBody(model, { tools = "one", stream = true, maxTokens = 24, prompt = "Reply with exactly OK." } = {}) {
  const body = {
    model,
    messages: [
      { role: "system", content: "You are Argonaut, an autonomous coding agent working inside a terminal." },
      { role: "user", content: prompt },
    ],
    max_tokens: maxTokens,
    stream,
  };
  if (tools === "one") {
    body.tools = [TOOL];
    body.tool_choice = "auto";
  } else if (tools === "empty") {
    body.tools = [];
  }
  if (stream) body.stream_options = { include_usage: true };
  return JSON.stringify(body);
}

async function send(path, { method = "POST", headers, rawBody, timeoutMs = 60000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${SITE}${path}`, { method, headers, body: rawBody, signal: controller.signal, redirect: "error" });
    const text = await res.text();
    return { status: res.status, contentType: res.headers.get("content-type"), retryAfter: res.headers.get("retry-after"), text };
  } catch (error) {
    return { status: 0, error: String(error?.message ?? error) };
  } finally {
    clearTimeout(timer);
  }
}

function short(text, n = 220) {
  const one = String(text ?? "").replace(/\s+/g, " ").trim();
  return one.length > n ? `${one.slice(0, n)}…` : one;
}

function summary(res) {
  const out = { status: res.status, contentType: res.contentType };
  if (res.retryAfter) out.retryAfter = res.retryAfter;
  if (res.error) out.error = res.error;
  let parsed;
  try { parsed = JSON.parse(res.text); } catch { parsed = undefined; }
  if (parsed?.error) out.error = parsed.error.message ?? parsed.error;
  else if (parsed?.message) out.message = parsed.message;
  else if (typeof parsed?.plan === "string") out.plan = parsed.plan;
  else if (parsed?.choices) out.content = short(parsed.choices[0]?.message?.content ?? "", 60);
  else if (res.contentType?.includes("text/event-stream")) {
    const lines = res.text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim());
    const done = lines.includes("[DONE]");
    const events = lines.filter((l) => l !== "[DONE]").map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    const content = events.map((e) => e.choices?.[0]?.delta?.content ?? "").join("");
    const usage = events.find((e) => e.usage)?.usage;
    const finish = events.map((e) => e.choices?.[0]?.finish_reason).filter(Boolean).pop();
    out.content = short(content, 80);
    out.done = done;
    out.events = events.length;
    if (finish) out.finish = finish;
    if (usage) out.usage = usage;
  } else out.body = short(res.text);
  return out;
}

async function me(device, extra = {}) {
  const headers = { accept: "application/json", "x-argonaut-device": device, "x-argonaut-version": VERSION, ...extra };
  return send("/cli/me", { method: "GET", headers });
}

async function chat(model = BASELINE_MODEL, { device = newDevice(), bodyOpts = {}, transform = (x) => x, timeoutMs = 60000 } = {}) {
  const raw = chatBody(model, bodyOpts);
  const session = newSession();
  const ts = Math.floor(Date.now() / 1000);
  const headers = signHeaders(raw, { device, session, ts });
  const next = transform({ headers: { ...headers }, raw, device, session, ts });
  const res = await send("/v1/chat/completions", { headers: next.headers, rawBody: next.raw, timeoutMs });
  return { res, raw, device, session, headers: next.headers };
}

async function variation(name, opts = {}) {
  const { res, device } = await chat(opts.model ?? BASELINE_MODEL, opts);
  return { name, device, ...summary(res) };
}

async function experimentContract() {
  const rows = [];
  rows.push(await variation("baseline_stream_tools1", {}));
  rows.push(await variation("non_stream_tools1", { bodyOpts: { stream: false } }));
  rows.push(await variation("no_auth_header", { transform: (x) => { delete x.headers.authorization; return x; } }));
  rows.push(await variation("no_tools", { bodyOpts: { tools: "none" } }));
  rows.push(await variation("empty_tools", { bodyOpts: { tools: "empty" } }));
  rows.push(await variation("no_device", { transform: (x) => { delete x.headers["x-argonaut-device"]; return x; } }));
  rows.push(await variation("short_device", { transform: (x) => { x.headers["x-argonaut-device"] = "abcdef0123456789"; return x; } }));
  rows.push(await variation("uppercase_device", { transform: (x) => { x.headers["x-argonaut-device"] = x.headers["x-argonaut-device"].toUpperCase(); return x; } }));
  rows.push(await variation("no_version", { transform: (x) => { delete x.headers["x-argonaut-version"]; return x; } }));
  rows.push(await variation("wrong_version", { transform: (x) => { x.headers["x-argonaut-version"] = "9.9.9"; return x; } }));
  rows.push(await variation("no_session_header", { transform: (x) => { delete x.headers["x-argonaut-session"]; x.headers["x-argonaut-sig"] = requestSignature(x.ts, x.device, "", x.raw); return x; } }));
  rows.push(await variation("empty_session_header", { transform: (x) => { x.session = ""; x.headers["x-argonaut-session"] = ""; x.headers["x-argonaut-sig"] = requestSignature(x.ts, x.device, "", x.raw); return x; } }));
  rows.push(await variation("no_ts", { transform: (x) => { delete x.headers["x-argonaut-ts"]; return x; } }));
  rows.push(await variation("no_sig", { transform: (x) => { delete x.headers["x-argonaut-sig"]; return x; } }));
  rows.push(await variation("wrong_sig", { transform: (x) => { x.headers["x-argonaut-sig"] = "0".repeat(64); return x; } }));
  rows.push(await variation("stale_ts_1h", { transform: (x) => { const ts = Math.floor(Date.now() / 1000) - 3600; x.ts = ts; x.headers["x-argonaut-ts"] = String(ts); x.headers["x-argonaut-sig"] = requestSignature(ts, x.device, x.session, x.raw); return x; } }));
  rows.push(await variation("future_ts_1h", { transform: (x) => { const ts = Math.floor(Date.now() / 1000) + 3600; x.ts = ts; x.headers["x-argonaut-ts"] = String(ts); x.headers["x-argonaut-sig"] = requestSignature(ts, x.device, x.session, x.raw); return x; } }));
  rows.push(await variation("tampered_body", { transform: (x) => { const p = JSON.parse(x.raw); p.messages[1].content = "Say yes."; x.raw = JSON.stringify(p); return x; } }));
  for (const r of rows) console.log(JSON.stringify(r));
}

async function experimentModels() {
  const device = FIXED_DEVICE ?? newDevice();
  console.log("using device", device);
  for (const model of ANON_MODELS) {
    const r = await variation(model, { model, device });
    console.log(JSON.stringify(r));
  }
  console.log(JSON.stringify(await variation("paid_model_glm_5_4", { model: "glm-5.4", device })));
  console.log(JSON.stringify(await variation("unknown_model", { model: "does-not-exist", device })));
}

async function experimentExtra() {
  const device = FIXED_DEVICE ?? newDevice();
  console.log("using device", device);
  console.log(JSON.stringify(await variation("wrong_version", { device, transform: (x) => { x.headers["x-argonaut-version"] = "9.9.9"; return x; } })));
  console.log(JSON.stringify(await variation("no_auth_header", { device, transform: (x) => { delete x.headers.authorization; return x; } })));
  console.log(JSON.stringify(await variation("malformed_session", { device, transform: (x) => { x.session = "not-a-session"; x.headers["x-argonaut-session"] = x.session; x.headers["x-argonaut-sig"] = requestSignature(x.ts, x.device, x.session, x.raw); return x; } })));
  console.log(JSON.stringify(await variation("empty_session_header", { device, transform: (x) => { x.session = ""; x.headers["x-argonaut-session"] = ""; x.headers["x-argonaut-sig"] = requestSignature(x.ts, x.device, "", x.raw); return x; } })));
  console.log(JSON.stringify(await variation("bad_token", { device, transform: (x) => { x.headers.authorization = "Bearer not-a-real-token"; return x; } })));
}

async function experimentDevices() {
  const a = newDevice();
  const b = newDevice();
  console.log("A", a, "B", b);
  const beforeA = await me(a);
  console.log("beforeA", short(beforeA.text, 300));
  const first = await variation("A_first", { device: a });
  console.log(JSON.stringify(first));
  const afterA = await me(a);
  const afterB = await me(b);
  const parseLimits = (res) => { try { return JSON.parse(res.text).limits.limits.map((x) => ({ id: x.id, used: x.used, requestsUsed: x.requestsUsed })); } catch { return short(res.text); } };
  console.log("afterA", JSON.stringify(parseLimits(afterA)));
  console.log("afterB", JSON.stringify(parseLimits(afterB)));
  const second = await variation("B_first", { device: b });
  console.log(JSON.stringify(second));
  console.log("afterB2", JSON.stringify(parseLimits(await me(b))));
}

async function experimentPing() {
  const device = FIXED_DEVICE ?? newDevice();
  const model = process.argv[3] ?? BASELINE_MODEL;
  const r = await variation("ping", { device, model });
  console.log(JSON.stringify(r));
  const after = await me(device);
  try {
    console.log("limits", JSON.stringify(JSON.parse(after.text).limits.limits.map((x) => ({ id: x.id, used: x.used, requestsUsed: x.requestsUsed }))));
  } catch {}
}

async function experimentNoTools() {
  const device = FIXED_DEVICE ?? newDevice();
  const raw = JSON.stringify({
    model: BASELINE_MODEL,
    messages: [{ role: "user", content: "Reply with exactly OK." }],
    max_tokens: 16,
    stream: true,
    stream_options: { include_usage: true },
    tools: [TOOL],
    tool_choice: "none",
  });
  const ts = Math.floor(Date.now() / 1000);
  const session = newSession();
  const headers = signHeaders(raw, { device, session, ts });
  const res = await send("/v1/chat/completions", { headers, rawBody: raw });
  console.log(JSON.stringify({ name: "injected_tool_choice_none", ...summary(res) }));
}

async function experimentCooldown() {
  const device = FIXED_DEVICE ?? newDevice();
  console.log("using device", device);
  const once = async (label) => {
    const raw = chatBody(BASELINE_MODEL, { maxTokens: 16 });
    const ts = Math.floor(Date.now() / 1000);
    const session = newSession();
    const headers = signHeaders(raw, { device, session, ts });
    const res = await send("/v1/chat/completions", { headers, rawBody: raw });
    console.log(JSON.stringify({ label, ...summary(res) }));
    return res.status;
  };
  let elapsed = 0;
  let status = await once("initial");
  if (status !== 200) return;
  for (const wait of [1000, 2000, 4000, 8000, 15000, 30000]) {
    await new Promise((r) => setTimeout(r, wait));
    elapsed += wait;
    status = await once(`after_${elapsed}ms`);
    if (status === 200) break;
  }
}

async function experimentLock() {
  const device = FIXED_DEVICE ?? newDevice();
  console.log("using device", device);
  const session = newSession();
  async function one(name, model, { session: useSession = session, delayMs = 0 } = {}) {
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    const raw = chatBody(model, { maxTokens: 16 });
    const ts = Math.floor(Date.now() / 1000);
    const headers = signHeaders(raw, { device, session: useSession, ts });
    const res = await send("/v1/chat/completions", { headers, rawBody: raw });
    console.log(JSON.stringify({ name, model, session: useSession, delayMs, ...summary(res) }));
  }
  await one("1_qwen_immediate", "qwen4-35b-a3b-abliterated", { session });
  await one("2_qwen_immediate", "qwen4-35b-a3b-abliterated", { session });
  await one("3_gpt6_after_1s", "gpt-6-astra", { session, delayMs: 1000 });
  await one("4_aethos_after_2s", "aethos-symbiosis-v2", { session, delayMs: 2000 });
  await one("5_palamedes_after_2s", "aethos-palamedes", { session, delayMs: 2000 });
  await one("6_cerberus_after_2s", "aethos-cerberus", { session, delayMs: 2000 });
  await one("7_glm54_after_2s", "glm-5.4", { session, delayMs: 2000 });
  await one("8_unknown_after_2s", "does-not-exist", { session, delayMs: 2000 });
}

async function experimentSingle() {
  const device = newDevice();
  console.log("device", device);
  const who = await me(device);
  console.log("/cli/me:", short(who.text, 300));
  const { res, raw, session, headers } = await chat(BASELINE_MODEL, { device });
  console.log("headers:", JSON.stringify(Object.fromEntries(Object.entries(headers).filter(([k]) => k.startsWith("x-argonaut") || k === "authorization"))));
  console.log("body bytes:", raw.length, "session", session);
  console.log("result:", JSON.stringify(summary(res)));
  writeFileSync("/tmp/argo-sse-sample.txt", res.text ?? "");
  console.log("saved /tmp/argo-sse-sample.txt bytes", (res.text ?? "").length);
  const after = await me(device);
  console.log("/cli/me after:", short(after.text, 500));
}

const which = process.argv[2] ?? "single";
if (import.meta.main) {
  if (which === "contract") await experimentContract();
  else if (which === "models") await experimentModels();
  else if (which === "devices") await experimentDevices();
  else if (which === "single") await experimentSingle();
  else if (which === "extra") await experimentExtra();
  else if (which === "lock") await experimentLock();
  else if (which === "ping") await experimentPing();
  else if (which === "cooldown") await experimentCooldown();
  else if (which === "notools") await experimentNoTools();
  else {
    console.error("usage: bun probe/argo-probe.mjs [contract|models|devices|single|extra|lock|ping|cooldown|notools]");
    process.exit(2);
  }
}
