import { afterEach, describe, expect, test } from "bun:test";
import { createHash, createHmac } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  API_BASE,
  MODELS,
  MODEL_IDS,
  NPM,
  PROVIDER,
  SIGNED_IN_MODELS,
  SIGNED_IN_MODEL_IDS,
  modelRows,
} from "../src/models.mjs";
import {
  ANON_TOKEN,
  NOOP_TOOL,
  SESSION_HEADER,
  SESSION_RE,
  SIGNING_KEY,
  VERSION,
  ArgoPluginError,
  createSerialQueue,
  deviceFile,
  deviceOf,
  ensureDeviceId,
  fetchAccount,
  forwardChat,
  isOAuth,
  normalizeSession,
  parseExpiry,
  pollDeviceToken,
  prepareBody,
  refreshToken,
  requestSignature,
  signHeaders,
  startDeviceFlow,
  usageOf,
  waitForDeviceToken,
} from "../src/argo.mjs";
import { createPlugin, _internal } from "../index.mjs";

const roots = [];
async function tempEnv() {
  const root = await mkdtemp(join(tmpdir(), "magpie-argo-test-"));
  roots.push(root);
  return { XDG_CONFIG_HOME: root };
}

afterEach(async () => {
  while (roots.length) await rm(roots.pop(), { recursive: true, force: true });
});

const DEVICE = "a".repeat(32);
const SESSION = `ses_${"b".repeat(32)}`;
const OAUTH = { type: "oauth", access: "argo-token", refresh: "argo-token", expires: 4102444800000, device: DEVICE };

function jsonResponse(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

describe("signature and request preparation", () => {
  test("signature is HMAC-SHA256 over ts, device, session and body hash", () => {
    const body = '{"model":"qwen4-35b-a3b-abliterated"}';
    const ts = 1780000000;
    const bodyHash = createHash("sha256").update(body).digest("hex");
    const expected = createHmac("sha256", SIGNING_KEY)
      .update(`${ts}\n${DEVICE}\n${SESSION}\n${bodyHash}`)
      .digest("hex");
    expect(expected).toMatch(/^[0-9a-f]{64}$/);
    expect(requestSignature(ts, DEVICE, SESSION, body)).toBe(expected);
    expect(requestSignature(ts, DEVICE, SESSION, body)).not.toBe(requestSignature(ts + 1, DEVICE, SESSION, body));
    expect(requestSignature(ts, DEVICE, SESSION, body)).not.toBe(requestSignature(ts, DEVICE, SESSION, `${body} `));
    expect(requestSignature(ts, DEVICE, SESSION, body)).not.toBe(requestSignature(ts, "c".repeat(32), SESSION, body));
  });

  test("headers carry device, version, session, fresh timestamp and valid signature", () => {
    const body = JSON.stringify({ model: MODELS[0].id, messages: [{ role: "user", content: "hi" }] });
    const ts = 1780000123;
    const headers = signHeaders({ device: DEVICE, session: SESSION, rawBody: body, ts });
    expect(headers.authorization).toBe(`Bearer ${ANON_TOKEN}`);
    expect(headers["x-argonaut-device"]).toBe(DEVICE);
    expect(headers["x-argonaut-version"]).toBe(VERSION);
    expect(headers["x-argonaut-session"]).toBe(SESSION);
    expect(headers["x-argonaut-ts"]).toBe(String(ts));
    expect(headers["x-argonaut-sig"]).toBe(requestSignature(ts, DEVICE, SESSION, body));
  });

  test("session ids are stable, valid ses_ hex, and random when empty", () => {
    expect(SESSION_RE.test(SESSION)).toBe(true);
    expect(normalizeSession(SESSION)).toBe(SESSION);
    const derived = normalizeSession("conversation-123");
    expect(SESSION_RE.test(derived)).toBe(true);
    expect(normalizeSession("conversation-123")).toBe(derived);
    expect(derived).not.toBe(normalizeSession("conversation-124"));
    const random = normalizeSession("");
    expect(SESSION_RE.test(random)).toBe(true);
    expect(normalizeSession("")).not.toBe(random);
  });

  test("prepareBody injects one noop tool with tool_choice none when tools are absent", () => {
    const raw = JSON.stringify({ model: MODELS[0].id, messages: [{ role: "user", content: "hi" }], stream: true });
    const body = JSON.parse(prepareBody(raw));
    expect(body.tools).toEqual([NOOP_TOOL]);
    expect(body.tool_choice).toBe("none");
    expect(body.stream_options).toEqual({ include_usage: true });
  });

  test("prepareBody replaces an empty tools array and preserves real tools", () => {
    const empty = prepareBody(JSON.stringify({ model: MODELS[0].id, messages: [], tools: [] }));
    expect(JSON.parse(empty).tools).toEqual([NOOP_TOOL]);

    const realTools = [{ type: "function", function: { name: "read", description: "read", parameters: { type: "object", properties: {} } } }];
    const kept = JSON.parse(prepareBody(JSON.stringify({ model: MODELS[0].id, messages: [], tools: realTools, tool_choice: "auto" })));
    expect(kept.tools).toEqual(realTools);
    expect(kept.tool_choice).toBe("auto");
    expect(kept.stream_options).toBeUndefined();
  });

  test("prepareBody rejects malformed JSON, missing model and non-anonymous model", () => {
    expect(() => prepareBody("{")).toThrow(ArgoPluginError);
    expect(() => prepareBody(JSON.stringify({ messages: [] }))).toThrow(/no model/);
    expect(() => prepareBody(JSON.stringify({ model: "glm-5.4", messages: [] }))).toThrow(/unknown anonymous model/);
    expect(() => prepareBody("[]")).toThrow(/JSON object/);
    expect(() => prepareBody(JSON.stringify({ model: MODELS[0].id, stream: true, stream_options: { include_usage: false } }))).not.toThrow();
    expect(JSON.parse(prepareBody(JSON.stringify({ model: MODELS[0].id, stream: true, stream_options: { include_usage: false } }))).stream_options.include_usage).toBe(true);
  });
});

describe("persistent device id", () => {
  test("creates one 32-hex id, mode 0600, and reuses it", async () => {
    const env = await tempEnv();
    const id = await ensureDeviceId(env);
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(await ensureDeviceId(env)).toBe(id);
    const file = deviceFile(env);
    expect(file).toBe(join(env.XDG_CONFIG_HOME, "magpie", "argo", "device-id"));
    expect((await readFile(file, "utf8")).trim()).toBe(id);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  test("concurrent first calls converge on one id", async () => {
    const env = await tempEnv();
    const ids = await Promise.all(Array.from({ length: 8 }, () => ensureDeviceId(env)));
    expect(new Set(ids).size).toBe(1);
    expect(ids[0]).toMatch(/^[0-9a-f]{32}$/);
  });

  test("a corrupted device file is replaced", async () => {
    const env = await tempEnv();
    await mkdir(join(env.XDG_CONFIG_HOME, "magpie", "argo"), { recursive: true });
    await writeFile(deviceFile(env), "not-a-device\n");
    const id = await ensureDeviceId(env);
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(id).not.toBe("not-a-device");
  });

  test("valid stored auth key wins over the state file", async () => {
    const env = await tempEnv();
    expect(await deviceOf({ type: "api", key: "f".repeat(32) }, env)).toBe("f".repeat(32));
    const generated = await deviceOf({ type: "api", key: "public" }, env);
    expect(generated).toMatch(/^[0-9a-f]{32}$/);
    expect(generated).toBe(await ensureDeviceId(env));
  });
});

describe("plugin hooks", () => {
  test("config declares argo as an OpenAI-compatible provider with every model api.id pinned", async () => {
    const env = await tempEnv();
    const hooks = createPlugin({ fetchImpl: async () => { throw new Error("no network"); }, env });
    const cfg = { provider: {} };
    await hooks.config(cfg);
    const provider = cfg.provider[PROVIDER];
    expect(provider.name).toBe("Argonaut (Argo free)");
    expect(provider.npm).toBe(NPM);
    expect(provider.api).toBe(API_BASE);
    expect(Object.keys(provider.models)).toEqual(MODELS.map((m) => m.id));
    for (const [id, row] of Object.entries(provider.models)) {
      expect(row.api.id).toBe(id);
      expect(row.api.url).toBe(API_BASE);
      expect(row.api.npm).toBe(NPM);
    }
  });

  test("provider.models returns all rows with distinct api.id values", async () => {
    const env = await tempEnv();
    const hooks = createPlugin({ fetchImpl: async () => { throw new Error("no network"); }, env });
    const rows = await hooks.provider.models({ models: modelRows() }, { auth: { type: "api", key: DEVICE } });
    expect(Object.keys(rows)).toEqual(MODELS.map((m) => m.id));
    for (const [id, row] of Object.entries(rows)) expect(row.api.id).toBe(id);
    const fallback = { models: { x: { id: "x" } } };
    expect(await hooks.provider.models(fallback, {})).toBe(fallback.models);
  });

  test("keyless sign-in generates and persists a device id, and reuses it on repeat", async () => {
    const env = await tempEnv();
    const hooks = createPlugin({ fetchImpl: async () => { throw new Error("no network"); }, env });
    const method = hooks.auth.methods[0];
    expect(method.type).toBe("api");
    expect(method.keyless).toBe(true);
    const first = await method.authorize();
    const second = await method.authorize();
    expect(first.type).toBe("success");
    expect(first.accountId).toBe("anonymous");
    expect(first.key).toMatch(/^[0-9a-f]{32}$/);
    expect(second.key).toBe(first.key);
    expect((await readFile(deviceFile(env), "utf8")).trim()).toBe(first.key);
  });

  test("chat.headers sets a stable Argo session id for this provider only", async () => {
    const env = await tempEnv();
    const hooks = createPlugin({ fetchImpl: async () => { throw new Error("no network"); }, env });
    const out = { headers: {} };
    await hooks["chat.headers"]({ model: { providerID: PROVIDER }, sessionID: "session-abc" }, out);
    expect(SESSION_RE.test(out.headers[SESSION_HEADER])).toBe(true);
    const again = { headers: {} };
    await hooks["chat.headers"]({ model: { providerID: PROVIDER }, sessionID: "session-abc" }, again);
    expect(again.headers[SESSION_HEADER]).toBe(out.headers[SESSION_HEADER]);

    const other = { headers: {} };
    await hooks["chat.headers"]({ model: { providerID: "zcode" }, sessionID: "session-abc" }, other);
    expect(other.headers[SESSION_HEADER]).toBeUndefined();
  });

  test("loader fetch signs the exact modified body and strips magpie headers", async () => {
    const env = await tempEnv();
    const device = await ensureDeviceId(env);
    const calls = [];
    const sse = 'data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n';
    const fakeFetch = async (url, init) => {
      calls.push({ url, init, headers: new Headers(init.headers) });
      return new Response(sse, {
        status: 200,
        headers: { "content-type": "text/event-stream; charset=utf-8", "content-encoding": "gzip" },
      });
    };
    const hooks = createPlugin({ fetchImpl: fakeFetch, env });
    const loader = await hooks.auth.loader(async () => ({ type: "api", key: device }));
    expect(loader.baseURL).toBe(API_BASE);
    expect(loader.apiKey).toBe(ANON_TOKEN);

    const requestSession = normalizeSession("magpie-session-1");
    const raw = JSON.stringify({ model: MODELS[0].id, messages: [{ role: "user", content: "hi" }], stream: true });
    const response = await loader.fetch(`${API_BASE}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        [SESSION_HEADER]: requestSession,
        "x-magpie-caller-agent": "test-agent",
        authorization: "Bearer wrong",
      },
      body: raw,
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(sse);
    expect(response.headers.get("content-encoding")).toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${API_BASE}/chat/completions`);
    const h = calls[0].headers;
    expect(h.get("authorization")).toBe(`Bearer ${ANON_TOKEN}`);
    expect(h.get("accept")).toBe("text/event-stream");
    expect(h.get("user-agent")).toBeNull();
    expect(h.get("x-argonaut-device")).toBe(device);
    expect(h.get("x-argonaut-version")).toBe(VERSION);
    expect(h.get("x-argonaut-session")).toBe(requestSession);
    expect(h.get(SESSION_HEADER)).toBeNull();
    expect(h.get("x-magpie-caller-agent")).toBeNull();
    const sent = JSON.parse(calls[0].init.body);
    expect(sent.tools).toEqual([NOOP_TOOL]);
    expect(sent.tool_choice).toBe("none");
    expect(sent.stream_options.include_usage).toBe(true);
    const ts = Number(h.get("x-argonaut-ts"));
    expect(h.get("x-argonaut-sig")).toBe(requestSignature(ts, device, requestSession, calls[0].init.body));
  });

  test("GET /models is answered locally without touching upstream", async () => {
    const env = await tempEnv();
    const hooks = createPlugin({ fetchImpl: async () => { throw new Error("must not call upstream"); }, env });
    const loader = await hooks.auth.loader(async () => ({ type: "api", key: DEVICE }));
    const response = await loader.fetch(`${API_BASE}/models`, { method: "GET" });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.object).toBe("list");
    expect(body.data.map((m) => m.id).sort()).toEqual([...MODEL_IDS].sort());
  });

  test("unsupported paths and malformed bodies return JSON errors", async () => {
    const env = await tempEnv();
    const hooks = createPlugin({ fetchImpl: async () => { throw new Error("must not call upstream"); }, env });
    const loader = await hooks.auth.loader(async () => ({ type: "api", key: DEVICE }));
    const missing = await loader.fetch(`${API_BASE}/completions`, { method: "POST", body: "{}" });
    expect(missing.status).toBe(404);
    expect((await missing.json()).error.message).toMatch(/not served/);
    const bad = await loader.fetch(`${API_BASE}/chat/completions`, { method: "POST", body: "{" });
    expect(bad.status).toBe(400);
    expect((await bad.json()).error.message).toMatch(/not valid JSON/);
  });
});

describe("serialization and upstream error handling", () => {
  test("a second request waits until the first response stream finishes", async () => {
    const env = await tempEnv();
    const device = await ensureDeviceId(env);
    let calls = 0;
    let firstController;
    const fakeFetch = async () => {
      calls += 1;
      if (calls === 1) {
        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          start(controller) {
            firstController = controller;
            controller.enqueue(encoder.encode("data: one\n\n"));
          },
        });
        return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      return new Response("data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
    };
    const hooks = createPlugin({ fetchImpl: fakeFetch, env });
    const loader = await hooks.auth.loader(async () => ({ type: "api", key: device }));
    const body = JSON.stringify({ model: MODELS[0].id, messages: [{ role: "user", content: "hi" }], stream: true });
    const first = await loader.fetch(`${API_BASE}/chat/completions`, { method: "POST", body });
    expect(first.status).toBe(200);
    expect(calls).toBe(1);

    const secondPromise = loader.fetch(`${API_BASE}/chat/completions`, { method: "POST", body });
    await new Promise((r) => setTimeout(r, 25));
    expect(calls).toBe(1);

    firstController.close();
    expect(await first.text()).toBe("data: one\n\n");
    const second = await secondPromise;
    expect(calls).toBe(2);
    expect(await second.text()).toBe("data: [DONE]\n\n");
  });

  test("an aborted response read/cancel releases the device queue", async () => {
    const env = await tempEnv();
    const device = await ensureDeviceId(env);
    let calls = 0;
    const fakeFetch = async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode("data: x\n\n")); } }), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      return new Response("data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
    };
    const hooks = createPlugin({ fetchImpl: fakeFetch, env });
    const loader = await hooks.auth.loader(async () => ({ type: "api", key: device }));
    const body = JSON.stringify({ model: MODELS[0].id, messages: [], stream: true });
    const first = await loader.fetch(`${API_BASE}/chat/completions`, { method: "POST", body });
    await first.body.cancel();
    const second = await loader.fetch(`${API_BASE}/chat/completions`, { method: "POST", body });
    expect(calls).toBe(2);
    expect(await second.text()).toBe("data: [DONE]\n\n");
  });

  test("the device lock 429 is retried and a quota 429 is passed through", async () => {
    const env = await tempEnv();
    const device = await ensureDeviceId(env);
    let queue = createSerialQueue();
    let calls = 0;
    const lockFetch = async () => {
      calls += 1;
      if (calls === 1) {
        return jsonResponse(429, { error: { message: "Another Argonaut run is already going on this device. Wait for it to finish." } });
      }
      return new Response('data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n', {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };
    const raw = JSON.stringify({ model: MODELS[0].id, messages: [{ role: "user", content: "hi" }], stream: true });
    const retried = await forwardChat(
      new Request(`${API_BASE}/chat/completions`, { method: "POST", body: raw }),
      { getAuth: async () => ({ type: "api", key: device }), env, queue, fetchImpl: lockFetch, retries: 1, sleepImpl: async () => {} },
    );
    expect(retried.status).toBe(200);
    expect(calls).toBe(2);
    expect(await retried.text()).toContain('"content":"OK"');

    calls = 0;
    queue = createSerialQueue();
    const quotaFetch = async () => {
      calls += 1;
      return jsonResponse(429, { error: { message: "Too many devices on this network today for the no-login lane." } });
    };
    const quota = await forwardChat(
      new Request(`${API_BASE}/chat/completions`, { method: "POST", body: raw }),
      { getAuth: async () => ({ type: "api", key: device }), env, queue, fetchImpl: quotaFetch, retries: 1, sleepImpl: async () => {} },
    );
    expect(quota.status).toBe(429);
    expect(calls).toBe(1);
    expect(quota.headers.get("x-magpie-sign-in")).toBe("kept");
    const quotaBody = await quota.json();
    expect(quotaBody.error.message).toMatch(/Too many devices/);
  });

  test("403, 401 and empty 503 bodies become JSON errors with the same status", async () => {
    const env = await tempEnv();
    const device = await ensureDeviceId(env);
    const raw = JSON.stringify({ model: MODELS[0].id, messages: [], tools: [NOOP_TOOL] });
    const cases = [
      { status: 403, body: { error: { message: "Use the Argonaut CLI to call this API." } }, match: /Argonaut CLI/ },
      { status: 401, body: { error: { message: "Missing or invalid API key." } }, match: /invalid API key/ },
    ];
    for (const item of cases) {
      const res = await forwardChat(
        new Request(`${API_BASE}/chat/completions`, { method: "POST", body: raw }),
        {
          getAuth: async () => ({ type: "api", key: device }),
          env,
          queue: createSerialQueue(),
          fetchImpl: async () => jsonResponse(item.status, item.body),
          retries: 0,
        },
      );
      expect(res.status).toBe(item.status);
      expect((await res.json()).error.message).toMatch(item.match);
    }
    const empty503 = await forwardChat(
      new Request(`${API_BASE}/chat/completions`, { method: "POST", body: raw }),
      {
        getAuth: async () => ({ type: "api", key: device }),
        env,
        queue: createSerialQueue(),
        fetchImpl: async () => new Response("", { status: 503 }),
        retries: 0,
      },
    );
    expect(empty503.status).toBe(503);
    expect((await empty503.json()).error.message).toBe("Argo upstream returned HTTP 503");
  });

  test("network failure becomes a 502 JSON error", async () => {
    const env = await tempEnv();
    const device = await ensureDeviceId(env);
    const raw = JSON.stringify({ model: MODELS[0].id, messages: [] });
    const res = await forwardChat(
      new Request(`${API_BASE}/chat/completions`, { method: "POST", body: raw }),
      {
        getAuth: async () => ({ type: "api", key: device }),
        env,
        queue: createSerialQueue(),
        fetchImpl: async () => { throw new Error("network down"); },
        retries: 0,
      },
    );
    expect(res.status).toBe(502);
    expect((await res.json()).error.message).toMatch(/network down/);
  });
});

describe("account sign-in protocol", () => {
  test("starts a device flow with the CLI headers and body", async () => {
    let seen;
    const flow = await startDeviceFlow({
      device: DEVICE,
      fetchImpl: async (url, init) => {
        seen = { url, headers: new Headers(init.headers), body: JSON.parse(init.body) };
        return jsonResponse(200, {
          device_code: "device-code",
          user_code: "ABCD-1234",
          verify_url: "https://argoai.top/cli/auth?code=ABCD-1234",
          interval: 5,
          expires_in: 600,
        });
      },
    });
    expect(seen.url).toBe("https://argoai.top/cli/device");
    expect(seen.headers.get("x-argonaut-device")).toBe(DEVICE);
    expect(seen.headers.get("x-argonaut-version")).toBe(VERSION);
    expect(seen.headers.get("content-type")).toBe("application/json");
    expect(seen.body).toEqual({ client: "argonaut", version: VERSION, device: DEVICE });
    expect(flow).toEqual({
      deviceCode: "device-code",
      userCode: "ABCD-1234",
      verifyUrl: "https://argoai.top/cli/auth?code=ABCD-1234",
      interval: 5,
      expiresIn: 600,
    });
  });

  test("polls pending, invalid and successful token states", async () => {
    const statuses = [
      new Response(null, { status: 428 }),
      new Response(null, { status: 410 }),
      jsonResponse(200, { token: "tok", expires_at: 1800000000 }),
    ];
    const poll = () => pollDeviceToken({ device: DEVICE, deviceCode: "dc", fetchImpl: async () => statuses.shift() });
    expect((await poll()).status).toBe("pending");
    expect((await poll()).status).toBe("invalid");
    const ok = await poll();
    expect(ok.status).toBe("success");
    expect(ok.token).toBe("tok");
    expect(ok.expiresAt).toBe(1800000000000);
  });

  test("waits the advertised interval and returns the token", async () => {
    const replies = [
      new Response(null, { status: 428 }),
      jsonResponse(200, { token: "tok", expires_in: 3600 }),
    ];
    const sleeps = [];
    const result = await waitForDeviceToken({
      device: DEVICE,
      deviceCode: "dc",
      interval: 5,
      expiresIn: 600,
      fetchImpl: async () => replies.shift(),
      sleepImpl: async (ms) => sleeps.push(ms),
      now: () => 1000,
    });
    expect(sleeps).toEqual([5000]);
    expect(result.status).toBe("success");
    expect(result.token).toBe("tok");
    expect(result.expiresAt).toBeGreaterThan(1000);
  });

  test("refreshes with the access token and parses the new expiry", async () => {
    let seen;
    const result = await refreshToken({
      device: DEVICE,
      token: "old-token",
      fetchImpl: async (url, init) => {
        seen = { url, headers: new Headers(init.headers) };
        return jsonResponse(200, { token: "new-token", expires_at: "2027-01-01T00:00:00.000Z" });
      },
    });
    expect(seen.url).toBe("https://argoai.top/cli/refresh");
    expect(seen.headers.get("authorization")).toBe("Bearer old-token");
    expect(seen.headers.get("x-argonaut-device")).toBe(DEVICE);
    expect(result).toEqual({ token: "new-token", expiresAt: Date.parse("2027-01-01T00:00:00.000Z") });
    await expect(
      refreshToken({ device: DEVICE, token: "bad", fetchImpl: async () => jsonResponse(401, { error: "unauthorized" }) }),
    ).rejects.toMatchObject({ status: 401 });
  });

  test("parses seconds, milliseconds and date strings", () => {
    expect(parseExpiry(1800000000)).toBe(1800000000000);
    expect(parseExpiry(1800000000000)).toBe(1800000000000);
    expect(parseExpiry("1800000000")).toBe(1800000000000);
    expect(parseExpiry("2027-01-01T00:00:00.000Z")).toBe(Date.parse("2027-01-01T00:00:00.000Z"));
    expect(parseExpiry(null)).toBe(0);
    expect(parseExpiry("not-a-date")).toBe(0);
  });
});

describe("account plugin hooks", () => {
  test("plugin auth allows multiple accounts", async () => {
    const env = await tempEnv();
    const hooks = createPlugin({ fetchImpl: async () => { throw new Error("no network"); }, env });
    expect(hooks.auth.single).toBe(false);
  });

  test("two OAuth sign-ins use distinct devices and account identities", async () => {
    const env = await tempEnv();
    let email = "first@example.com";
    const fakeFetch = async (url) => {
      const path = new URL(url).pathname;
      if (path === "/cli/device") {
        return jsonResponse(200, {
          device_code: "device-code",
          user_code: "ABCD-1234",
          verify_url: "https://argoai.top/cli/auth?code=ABCD-1234",
          interval: 5,
          expires_in: 600,
        });
      }
      if (path === "/cli/token") return jsonResponse(200, { token: "tok", expires_at: "2027-01-01T00:00:00.000Z" });
      if (path === "/cli/me") return jsonResponse(200, { plan: "scout", email });
      throw new Error(`unexpected ${path}`);
    };
    const hooks = createPlugin({ fetchImpl: fakeFetch, env });
    const method = hooks.auth.methods.find((m) => m.type === "oauth");
    const firstSignIn = await method.authorize();
    const first = await firstSignIn.callback(undefined, {});
    email = "second@example.com";
    const secondSignIn = await method.authorize();
    const second = await secondSignIn.callback(undefined, {});
    expect(first.accountId).toBe("first@example.com");
    expect(second.accountId).toBe("second@example.com");
    expect(first.device).toMatch(/^[0-9a-f]{32}$/);
    expect(second.device).toMatch(/^[0-9a-f]{32}$/);
    expect(second.device).not.toBe(first.device);
  });

  test("the OAuth method starts a device sign-in and returns a renewing account", async () => {
    const env = await tempEnv();
    const calls = [];
    const fakeFetch = async (url, init) => {
      const path = new URL(url).pathname;
      calls.push(path);
      if (path === "/cli/device") {
        return jsonResponse(200, {
          device_code: "device-code",
          user_code: "ABCD-1234",
          verify_url: "https://argoai.top/cli/auth?code=ABCD-1234",
          interval: 5,
          expires_in: 600,
        });
      }
      if (path === "/cli/token") return jsonResponse(200, { token: "tok", expires_at: "2027-01-01T00:00:00.000Z" });
      if (path === "/cli/me") return jsonResponse(200, { plan: "scout", email: "user@example.com" });
      throw new Error(`unexpected ${path}`);
    };
    const hooks = createPlugin({ fetchImpl: fakeFetch, env });
    const method = hooks.auth.methods.find((m) => m.type === "oauth");
    const signIn = await method.authorize();
    expect(signIn.method).toBe("auto");
    expect(signIn.url).toBe("https://argoai.top/cli/auth?code=ABCD-1234");
    expect(signIn.instructions).toContain("ABCD-1234");
    const result = await signIn.callback(undefined, {});
    expect(result).toMatchObject({
      type: "success",
      access: "tok",
      refresh: "tok",
      expires: Date.parse("2027-01-01T00:00:00.000Z"),
      accountId: "user@example.com",
      plan: "scout",
      email: "user@example.com",
    });
    expect(result.device).toMatch(/^[0-9a-f]{32}$/);
    expect(calls).toEqual(["/cli/device", "/cli/token", "/cli/me"]);
  });

  test("the refresh hook renews the token and marks a rejected sign-in expired", async () => {
    const env = await tempEnv();
    const renewed = createPlugin({
      env,
      fetchImpl: async () => jsonResponse(200, { token: "new-token", expires_in: 3600 }),
    });
    const got = await renewed.auth.refresh(OAUTH);
    expect(got.access).toBe("new-token");
    expect(got.refresh).toBe("new-token");
    expect(got.expires).toBeGreaterThan(Date.now());

    const rejected = createPlugin({ env, fetchImpl: async () => jsonResponse(401, { error: "unauthorized" }) });
    await expect(rejected.auth.refresh(OAUTH)).rejects.toMatchObject({ status: 401, signIn: "expired" });
  });

  test("signed-in models, /models and chat use the account token", async () => {
    const env = await tempEnv();
    let sent;
    const fakeFetch = async (url, init) => {
      sent = { headers: new Headers(init.headers), body: JSON.parse(init.body) };
      return new Response('data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n', {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };
    const hooks = createPlugin({ fetchImpl: fakeFetch, env });
    const rows = await hooks.provider.models({ models: modelRows() }, { auth: OAUTH });
    expect(Object.keys(rows)).toEqual(SIGNED_IN_MODELS.map((m) => m.id));
    expect(rows["nemotron-3-ultra-550b-a55b-uncensored:free"]).toBeDefined();
    expect(rows["glm-5.4"]).toBeUndefined();
    expect(rows["river/kimi-k3"]).toBeUndefined();

    const loader = await hooks.auth.loader(async () => OAUTH);
    const models = await loader.fetch(`${API_BASE}/models`, { method: "GET" });
    const listed = (await models.json()).data.map((m) => m.id);
    expect(listed.sort()).toEqual(SIGNED_IN_MODELS.map((m) => m.id).sort());
    expect(listed).toContain("nim/step-5-preview");

    const raw = JSON.stringify({ model: "nemotron-3-ultra-550b-a55b-uncensored:free", messages: [{ role: "user", content: "hi" }] });
    const response = await loader.fetch(`${API_BASE}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: raw,
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('"content":"OK"');
    expect(sent.headers.get("authorization")).toBe("Bearer argo-token");
    expect(sent.headers.get("x-argonaut-device")).toBe(DEVICE);
    expect(sent.body.model).toBe("nemotron-3-ultra-550b-a55b-uncensored:free");
    expect(() => prepareBody(raw)).toThrow(/unknown anonymous model/);
    expect(() => prepareBody(raw, SIGNED_IN_MODEL_IDS)).not.toThrow();
  });

  test("a signed-in 401 leaves the sign-in header off so magpie can mark and renew it", async () => {
    const env = await tempEnv();
    const hooks = createPlugin({ env, fetchImpl: async () => jsonResponse(401, { error: { message: "Missing or invalid API key." } }) });
    const loader = await hooks.auth.loader(async () => OAUTH);
    const response = await loader.fetch(`${API_BASE}/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "auto", messages: [] }),
    });
    expect(response.status).toBe(401);
    expect(response.headers.get("x-magpie-sign-in")).toBeNull();

    const anonymous = createPlugin({ env, fetchImpl: async () => jsonResponse(401, { error: { message: "Missing or invalid API key." } }) });
    const anonLoader = await anonymous.auth.loader(async () => ({ type: "api", key: DEVICE }));
    const anonResponse = await anonLoader.fetch(`${API_BASE}/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: MODELS[0].id, messages: [] }),
    });
    expect(anonResponse.headers.get("x-magpie-sign-in")).toBe("kept");
  });

  test("signed-in usage sends the bearer token to /cli/me", async () => {
    let seen;
    await usageOf(DEVICE, {
      token: "argo-token",
      fetchImpl: async (url, init) => {
        seen = new Headers(init.headers);
        return jsonResponse(200, { plan: "scout", limits: { limits: [{ id: "scout", used: 2, limit: 10 }] } });
      },
    });
    expect(seen.get("authorization")).toBe("Bearer argo-token");
    expect(seen.get("x-argonaut-device")).toBe(DEVICE);
  });
});

describe("usage", () => {
  test("maps anonymous meters to magpie quota windows", async () => {
    const env = await tempEnv();
    let seen;
    const status = await usageOf(DEVICE, {
      fetchImpl: async (url, init) => {
        seen = { url, headers: new Headers(init.headers) };
        return jsonResponse(200, {
          plan: "anon",
          anon: true,
          limits: {
            limits: [
              { id: "anon-qwen", label: "Qwen (no login)", used: 1_000_000, limit: 10_000_000, resetsAt: "2026-12-18T00:00:00.000Z" },
              { id: "anon-astra", label: "GPT-6.3 Astra (no login)", used: 0, limit: 5_000_000, resetsAt: "2026-12-18T00:00:00.000Z" },
            ],
          },
        });
      },
    });
    expect(status.plan).toBe("Argo (anonymous)");
    expect(status.windows).toHaveLength(2);
    expect(status.windows[0]).toMatchObject({ name: "Qwen (no login)", used: 10, remaining: 90, amount: 1_000_000, limit: 10_000_000, unit: "tokens", resetsAt: "2026-12-18T00:00:00.000Z" });
    expect(status.windows[1]).toMatchObject({ used: 0, remaining: 100, amount: 0, limit: 5_000_000 });
    expect(seen.url).toBe("https://argoai.top/cli/me");
    expect(seen.headers.get("x-argonaut-device")).toBe(DEVICE);
    expect(seen.headers.get("x-argonaut-version")).toBe(VERSION);
  });

  test("auth.usage returns error and empty windows when /cli/me fails", async () => {
    const env = await tempEnv();
    const device = await ensureDeviceId(env);
    const hooks = createPlugin({
      env,
      fetchImpl: async () => jsonResponse(500, { error: { message: "upstream down" } }),
    });
    const result = await hooks.auth.usage(async () => ({ type: "api", key: device }));
    expect(result.windows).toEqual([]);
    expect(result.error).toMatch(/HTTP 500/);
  });
});
