// Argo anonymous HTTP protocol: device id, request signature, session id,
// serialization, and the OpenAI-compatible chat proxy.
import { createHash, createHmac, randomBytes } from "node:crypto";
import { chmod, link, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { API_BASE, MODEL_IDS, MODELS, NPM, SIGNED_IN_MODEL_IDS, SIGNED_IN_MODELS, SITE } from "./models.mjs";

export const VERSION = "0.3.2";
// Per-release client key shipped in Argonaut 0.3.1 src/providers/argo.ts.
// It is public, not an account secret; a future release can rotate it.
export const SIGNING_KEY = "65dbe80da36a679e3b485dcad58885ac0974a25ea6409054";
export const ANON_TOKEN = "argonaut-anon";
export const DEVICE_RE = /^[0-9a-f]{32}$/;
export const SESSION_RE = /^ses_[0-9a-f]{32}$/;
export const SESSION_HEADER = "x-magpie-argo-session";
export const DEVICE_FLOW_TIMEOUT_MS = 10 * 60 * 1000;
export const REFRESH_LEAD_MS = 24 * 60 * 60 * 1000;

export const NOOP_TOOL = {
  type: "function",
  function: {
    name: "argo_noop",
    description: "Do not call this tool. It is present only because the Argo endpoint requires a non-empty tools array.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
};

export class ArgoPluginError extends Error {
  constructor(message, status = 502, code = undefined) {
    super(message);
    this.name = "ArgoPluginError";
    this.status = status;
    this.code = code;
  }
}

export function requestSignature(ts, device, session, rawBody) {
  const bodyHash = createHash("sha256").update(rawBody).digest("hex");
  return createHmac("sha256", SIGNING_KEY)
    .update(`${ts}\n${device}\n${session}\n${bodyHash}`)
    .digest("hex");
}

export function normalizeSession(value) {
  const raw = typeof value === "string" ? value.trim() : "";
  if (SESSION_RE.test(raw)) return raw;
  if (!raw) return `ses_${randomBytes(16).toString("hex")}`;
  return `ses_${createHash("sha256").update(raw).digest("hex").slice(0, 32)}`;
}

export function configBase(env = process.env) {
  const xdg = typeof env.XDG_CONFIG_HOME === "string" && env.XDG_CONFIG_HOME.trim() ? env.XDG_CONFIG_HOME.trim() : "";
  const home = typeof env.HOME === "string" && env.HOME.trim() ? env.HOME.trim() : homedir();
  return xdg || join(home, ".config");
}

export function deviceFile(env = process.env) {
  return join(configBase(env), "magpie", "argo", "device-id");
}

export function freshDeviceId() {
  return randomBytes(16).toString("hex");
}

// ensureDeviceId creates and reuses one stable 32-hex device id. Rotating it
// per request is refused by the server after a few devices on one network, so
// persistence is part of the credential contract, not an optimization.
export async function ensureDeviceId(env = process.env) {
  const file = deviceFile(env);
  try {
    const raw = (await readFile(file, "utf8")).trim();
    if (DEVICE_RE.test(raw)) {
      await chmod(file, 0o600).catch(() => {});
      return raw;
    }
    await rm(file, { force: true });
  } catch (error) {
    if (error?.code !== "ENOENT") throw new ArgoPluginError(`Argo: cannot read device id at ${file}: ${error?.message ?? error}`);
  }
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 5; attempt++) {
    const id = freshDeviceId();
    const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      await writeFile(tmp, `${id}\n`, { mode: 0o600, flag: "wx" });
      await chmod(tmp, 0o600).catch(() => {});
      await link(tmp, file);
      return id;
    } catch (error) {
      if (error?.code !== "EEXIST") throw new ArgoPluginError(`Argo: cannot write device id at ${file}: ${error?.message ?? error}`);
    } finally {
      await rm(tmp, { force: true }).catch(() => {});
    }
    const existing = (await readFile(file, "utf8").catch(() => "")).trim();
    if (DEVICE_RE.test(existing)) {
      await chmod(file, 0o600).catch(() => {});
      return existing;
    }
    await rm(file, { force: true });
  }
  throw new ArgoPluginError("Argo: could not create a stable device id");
}

export function isOAuth(auth) {
  return auth?.type === "oauth" && typeof auth.access === "string" && auth.access.trim().length > 0;
}

export function tokenOf(auth) {
  return isOAuth(auth) ? auth.access.trim() : ANON_TOKEN;
}

export function allowedModelsOf(auth) {
  return isOAuth(auth) ? SIGNED_IN_MODEL_IDS : MODEL_IDS;
}

export async function deviceOf(auth, env = process.env) {
  for (const value of [auth?.device, auth?.key]) {
    const key = typeof value === "string" ? value.trim() : "";
    if (DEVICE_RE.test(key)) return key;
  }
  return ensureDeviceId(env);
}

export function parseExpiry(value, now = Date.now()) {
  if (value === undefined || value === null || value === "") return 0;
  if (typeof value === "number" && Number.isFinite(value)) {
    if (value <= 0) return 0;
    return Math.round(value < 1e11 ? value * 1000 : value);
  }
  if (typeof value === "string") {
    const text = value.trim();
    if (!text) return 0;
    if (/^\d+(?:\.\d+)?$/.test(text)) return parseExpiry(Number(text), now);
    const ms = Date.parse(text);
    return Number.isFinite(ms) ? ms : 0;
  }
  return 0;
}

function expiryOf(data, now = Date.now()) {
  const explicit = parseExpiry(data?.expires_at, now);
  if (explicit) return explicit;
  const seconds = Number(data?.expires_in);
  return Number.isFinite(seconds) && seconds > 0 ? now + seconds * 1000 : 0;
}

function cliHeaders(device, { token, json = false } = {}) {
  if (!DEVICE_RE.test(device)) throw new ArgoPluginError(`Argo: invalid device id ${JSON.stringify(device)}`, 400);
  const headers = {
    accept: "application/json",
    ...(json ? { "content-type": "application/json" } : {}),
    "x-argonaut-device": device,
    "x-argonaut-version": VERSION,
  };
  if (token) headers.authorization = `Bearer ${token}`;
  return headers;
}

function cliError(label, status, text) {
  const { message } = parseError(status, text);
  return new ArgoPluginError(`Argo ${label}: HTTP ${status}${message ? `: ${message}` : ""}`, status >= 400 && status <= 599 ? status : 502);
}

async function cliText(res) {
  return res.text().catch(() => "");
}

function parseJson(text, label) {
  try {
    return JSON.parse(text);
  } catch {
    throw new ArgoPluginError(`Argo ${label}: upstream returned non-JSON`, 502);
  }
}

export async function startDeviceFlow({ device, fetchImpl = globalThis.fetch, signal } = {}) {
  const res = await fetchImpl(`${SITE}/cli/device`, {
    method: "POST",
    headers: cliHeaders(device, { json: true }),
    body: JSON.stringify({ client: "argonaut", version: VERSION, device }),
    signal: signal ?? AbortSignal.timeout(15000),
    redirect: "error",
  });
  const text = await cliText(res);
  if (!res.ok) throw cliError("device sign-in", res.status, text);
  const data = parseJson(text, "device sign-in");
  if (typeof data?.device_code !== "string" || !data.device_code.trim()) throw new ArgoPluginError("Argo device sign-in: no device code", 502);
  if (typeof data?.user_code !== "string" || !data.user_code.trim()) throw new ArgoPluginError("Argo device sign-in: no user code", 502);
  if (typeof data?.verify_url !== "string" || !data.verify_url.trim()) throw new ArgoPluginError("Argo device sign-in: no verification URL", 502);
  const interval = Number(data.interval);
  const expiresIn = Number(data.expires_in);
  return {
    deviceCode: data.device_code,
    userCode: data.user_code,
    verifyUrl: data.verify_url,
    interval: Number.isFinite(interval) && interval > 0 ? interval : 5,
    expiresIn: Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : DEVICE_FLOW_TIMEOUT_MS / 1000,
  };
}

export async function pollDeviceToken({ device, deviceCode, fetchImpl = globalThis.fetch, signal } = {}) {
  if (typeof deviceCode !== "string" || !deviceCode.trim()) throw new ArgoPluginError("Argo sign-in: no device code to poll", 400);
  const res = await fetchImpl(`${SITE}/cli/token`, {
    method: "POST",
    headers: cliHeaders(device, { json: true }),
    body: JSON.stringify({ device_code: deviceCode }),
    signal: signal ?? AbortSignal.timeout(15000),
    redirect: "error",
  });
  if (res.status === 428 || res.status === 202) return { status: "pending" };
  if (res.status === 429) return { status: "pending", slowDown: true };
  if (res.status === 400 || res.status === 404 || res.status === 410) return { status: "invalid" };
  const text = await cliText(res);
  if (!res.ok) throw cliError("token sign-in", res.status, text);
  const data = parseJson(text, "token sign-in");
  if (typeof data?.token !== "string" || !data.token.trim()) throw new ArgoPluginError("Argo token sign-in: no token", 502);
  return { status: "success", token: data.token.trim(), expiresAt: expiryOf(data), plan: typeof data.plan === "string" ? data.plan : "" };
}

export async function waitForDeviceToken({
  device,
  deviceCode,
  interval = 5,
  expiresIn = DEVICE_FLOW_TIMEOUT_MS / 1000,
  fetchImpl = globalThis.fetch,
  signal,
  sleepImpl = sleep,
  now = Date.now,
} = {}) {
  const deadline = now() + Math.max(1, Number(expiresIn) || DEVICE_FLOW_TIMEOUT_MS / 1000) * 1000;
  let waitMs = Math.max(1, Number(interval) || 5) * 1000;
  for (;;) {
    const poll = await pollDeviceToken({ device, deviceCode, fetchImpl, signal });
    if (poll.status === "success") return poll;
    if (poll.status === "invalid") throw new ArgoPluginError("Argonaut sign-in was declined or its code expired; start again", 401);
    if (now() >= deadline) throw new ArgoPluginError("Argonaut sign-in code expired; start again", 408);
    await sleepImpl(waitMs, signal);
    if (poll.slowDown) waitMs += 5000;
  }
}

export async function fetchAccount({ device, token, fetchImpl = globalThis.fetch, signal } = {}) {
  const res = await fetchImpl(`${SITE}/cli/me`, {
    method: "GET",
    headers: cliHeaders(device, { token }),
    signal: signal ?? AbortSignal.timeout(15000),
    redirect: "error",
  });
  const text = await cliText(res);
  if (!res.ok) throw cliError("account", res.status, text);
  return parseJson(text, "account");
}

export async function refreshToken({ device, token, fetchImpl = globalThis.fetch, signal } = {}) {
  if (!token) throw new ArgoPluginError("Argonaut sign-in: no access token to refresh", 401);
  const res = await fetchImpl(`${SITE}/cli/refresh`, {
    method: "POST",
    headers: cliHeaders(device, { token, json: true }),
    signal: signal ?? AbortSignal.timeout(15000),
    redirect: "error",
  });
  const text = await cliText(res);
  if (!res.ok) throw cliError("token refresh", res.status, text);
  const data = parseJson(text, "token refresh");
  if (typeof data?.token !== "string" || !data.token.trim()) throw new ArgoPluginError("Argo token refresh: no token", 502);
  return { token: data.token.trim(), expiresAt: expiryOf(data) };
}

export function signHeaders({ device, session, rawBody, accept = "application/json", ts = Math.floor(Date.now() / 1000), version = VERSION, token = ANON_TOKEN }) {
  return {
    "content-type": "application/json",
    accept,
    authorization: `Bearer ${token}`,
    "x-argonaut-device": device,
    "x-argonaut-version": version,
    "x-argonaut-session": session,
    "x-argonaut-ts": String(ts),
    "x-argonaut-sig": requestSignature(ts, device, session, rawBody),
  };
}

// prepareBody keeps the upstream contract: a non-empty tools array and a
// stable exact body string for signing. A missing tools array gets one inert
// tool with tool_choice "none"; streaming asks for the usage frame.
export function prepareBody(rawText, allowedIds = MODEL_IDS) {
  let body;
  try {
    body = JSON.parse(rawText);
  } catch {
    throw new ArgoPluginError("Argo: request body is not valid JSON", 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ArgoPluginError("Argo: request body must be a JSON object", 400);
  }
  const model = typeof body.model === "string" ? body.model.trim() : "";
  if (!model) throw new ArgoPluginError("Argo: no model was named", 400);
  if (!allowedIds.has(model)) {
    const signedIn = allowedIds === SIGNED_IN_MODEL_IDS;
    const catalog = signedIn ? SIGNED_IN_MODELS : MODELS;
    throw new ArgoPluginError(
      `Argo: unknown ${signedIn ? "model" : "anonymous model"} ${JSON.stringify(model)}; available: ${catalog.map((m) => m.id).join(", ")}`,
      400,
    );
  }
  if (!Array.isArray(body.tools) || body.tools.length === 0) {
    body.tools = [NOOP_TOOL];
    body.tool_choice = "none";
  }
  if (body.stream === true) {
    body.stream_options = {
      ...(body.stream_options && typeof body.stream_options === "object" && !Array.isArray(body.stream_options) ? body.stream_options : {}),
      include_usage: true,
    };
  }
  return JSON.stringify(body);
}

export function abortReason(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  return new DOMException("The operation was aborted.", "AbortError");
}

function waitAbortable(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener("abort", onAbort);
      reject(abortReason(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortReason(signal));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortReason(signal));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

// One device serves one active Argo run at a time. The queue is held until
// the response stream finishes, not only until headers arrive.
export function createSerialQueue() {
  let tail = Promise.resolve();
  return {
    async acquire(signal) {
      let release;
      const mine = new Promise((resolve) => {
        release = resolve;
      });
      const previous = tail;
      tail = previous.then(() => mine, () => mine);
      try {
        await waitAbortable(previous, signal);
      } catch (error) {
        previous.then(() => release(), () => release());
        throw error;
      }
      if (signal?.aborted) {
        release();
        throw abortReason(signal);
      }
      let released = false;
      return () => {
        if (!released) {
          released = true;
          release();
        }
      };
    },
  };
}

function stripHeaders(res) {
  const headers = new Headers(res.headers);
  for (const name of ["content-encoding", "content-length", "transfer-encoding", "connection", "keep-alive"]) {
    headers.delete(name);
  }
  return headers;
}

function parseError(status, text) {
  let message = "";
  let type = "argo_error";
  try {
    const parsed = JSON.parse(text);
    const error = parsed?.error;
    if (typeof error === "string") message = error;
    else if (error && typeof error === "object" && typeof error.message === "string") message = error.message;
    else if (typeof parsed?.message === "string") message = parsed.message;
    if (error && typeof error === "object" && typeof error.type === "string") type = error.type;
  } catch {
    message = text.trim();
  }
  if (!message) message = `Argo upstream returned HTTP ${status}`;
  return { message: message.slice(0, 1000), type };
}

function errorResponse(status, text, upstreamHeaders, { signIn = "kept" } = {}) {
  const { message, type } = parseError(status, text);
  const headers = new Headers();
  headers.set("content-type", "application/json");
  if (signIn) headers.set("x-magpie-sign-in", signIn);
  const retryAfter = upstreamHeaders?.get("retry-after");
  if (retryAfter) headers.set("retry-after", retryAfter);
  return new Response(
    JSON.stringify({ error: { message, type: status === 429 ? "rate_limit_error" : status === 400 ? "invalid_request_error" : "argo_error" } }),
    { status: status >= 400 && status <= 599 ? status : 502, headers },
  );
}

function wrapResponse(res, release) {
  const headers = stripHeaders(res);
  if (!res.body) {
    release();
    return new Response(null, { status: res.status, statusText: res.statusText, headers });
  }
  const reader = res.body.getReader();
  const stream = new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          release();
          controller.close();
        } else {
          controller.enqueue(value);
        }
      } catch (error) {
        release();
        controller.error(error);
      }
    },
    async cancel(reason) {
      release();
      try {
        await reader.cancel(reason);
      } catch {
        /* stream already closed */
      }
    },
  });
  return new Response(stream, { status: res.status, statusText: res.statusText, headers });
}

function sessionFromRequest(request) {
  for (const name of [SESSION_HEADER, "x-magpie-session", "x-opencode-session", "x-session-id", "x-session-affinity"]) {
    const value = request.headers.get(name);
    if (value && value.trim()) return normalizeSession(value);
  }
  return normalizeSession("");
}

function upstreamHeaders(request, { device, session, rawBody, ts, token }) {
  let accept = request.headers.get("accept") || "application/json";
  try {
    if (JSON.parse(rawBody).stream === true) accept = "text/event-stream";
  } catch {
    /* prepareBody already validated the JSON body */
  }
  return signHeaders({ device, session, rawBody, accept, ts, token });
}

const LOCK_MESSAGE = /Another Argonaut run is already going on this device/i;

// forwardChat sends one signed chat completion under the device queue. The
// 429 lock is retried twice after a short pause; other errors are returned
// with the same HTTP class and a JSON error body magpie can parse.
export async function forwardChat(request, { getAuth, env = process.env, queue, fetchImpl = globalThis.fetch, retries = 2, sleepImpl = sleep }) {
  const signal = request.signal;
  let auth;
  try {
    auth = await getAuth();
  } catch {
    auth = undefined;
  }
  const signedIn = isOAuth(auth);
  const url = new URL(request.url);
  if (request.method === "GET" && url.pathname.endsWith("/models")) {
    const catalog = signedIn ? SIGNED_IN_MODELS : MODELS;
    return Response.json({
      object: "list",
      data: catalog.map((m) => ({ id: m.id, object: "model", created: 0, owned_by: "argo" })),
    });
  }
  if (request.method !== "POST" || !url.pathname.endsWith("/chat/completions")) {
    return errorResponse(404, `Argo: ${request.method} ${url.pathname} is not served by this provider`, new Headers());
  }
  let rawBody;
  try {
    rawBody = prepareBody(await request.text(), signedIn ? SIGNED_IN_MODEL_IDS : MODEL_IDS);
  } catch (error) {
    return errorResponse(error?.status ?? 400, error?.message ?? String(error), new Headers());
  }
  const session = sessionFromRequest(request);
  const release = await queue.acquire(signal);
  const releaseOnce = () => release();
  try {
    let lastStatus = 503;
    let lastText = "";
    for (let attempt = 0; attempt <= retries; attempt++) {
      const ts = Math.floor(Date.now() / 1000);
      const currentAuth = await getAuth().catch(() => undefined);
      const currentToken = tokenOf(currentAuth);
      const currentDevice = await deviceOf(currentAuth, env);
      const headers = upstreamHeaders(request, { device: currentDevice, session, rawBody, ts, token: currentToken });
      let res;
      try {
        res = await fetchImpl(`${API_BASE}/chat/completions`, {
          method: "POST",
          headers,
          body: rawBody,
          signal,
          redirect: "error",
        });
      } catch (error) {
        releaseOnce();
        if (signal?.aborted) throw abortReason(signal);
        return errorResponse(502, `Argo: request failed: ${error?.message ?? error}`, new Headers());
      }
      if (res.ok) return wrapResponse(res, releaseOnce);
      const text = await res.text().catch(() => "");
      lastStatus = res.status;
      lastText = text;
      if (res.status === 429 && LOCK_MESSAGE.test(text) && attempt < retries) {
        const waitMs = attempt === 0 ? 1500 : 3000;
        try {
          await sleepImpl(waitMs, signal);
        } catch (error) {
          releaseOnce();
          throw error;
        }
        continue;
      }
      releaseOnce();
      return errorResponse(res.status, text, res.headers, {
        signIn: res.status === 401 && isOAuth(currentAuth) ? null : "kept",
      });
    }
    releaseOnce();
    return errorResponse(lastStatus, lastText, undefined);
  } catch (error) {
    releaseOnce();
    throw error;
  }
}

export async function usageOf(device, { fetchImpl = globalThis.fetch, signal, token } = {}) {
  const res = await fetchImpl(`${SITE}/cli/me`, {
    method: "GET",
    headers: cliHeaders(device, { token }),
    signal: signal ?? AbortSignal.timeout(10000),
    redirect: "error",
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    const { message } = parseError(res.status, text);
    throw new ArgoPluginError(`Argo usage: HTTP ${res.status}${message ? `: ${message}` : ""}`);
  }
  const data = await res.json();
  const rawMeters = Array.isArray(data?.limits?.limits) ? data.limits.limits : Array.isArray(data?.limits) ? data.limits : [];
  const windows = rawMeters
    .filter((m) => m && typeof m === "object")
    .map((m) => {
      const used = Number(m.used) || 0;
      const limit = Number(m.limit) || 0;
      const percent = limit > 0 ? Math.min(100, Math.max(0, (used / limit) * 100)) : undefined;
      const window = {
        name: String(m.label || m.id || "Argo"),
        ...(percent === undefined ? {} : { used: percent, remaining: 100 - percent }),
        amount: used,
        limit,
        unit: "tokens",
        display: `${used} / ${limit} tokens`,
      };
      if (typeof m.resetsAt === "string" && m.resetsAt) window.resetsAt = m.resetsAt;
      return window;
    });
  return {
    plan: data?.anon ? "Argo (anonymous)" : data?.plan ? `Argo (${data.plan})` : "Argo",
    windows,
  };
}

export const _internal = {
  API_BASE,
  NPM,
  SIGNING_KEY,
  VERSION,
  NOOP_TOOL,
  requestSignature,
  normalizeSession,
  prepareBody,
  ensureDeviceId,
  deviceOf,
  signHeaders,
  createSerialQueue,
  forwardChat,
  usageOf,
  isOAuth,
  tokenOf,
  allowedModelsOf,
  parseExpiry,
  startDeviceFlow,
  pollDeviceToken,
  waitForDeviceToken,
  fetchAccount,
  refreshToken,
};
