// Live verification through a running magpie gateway with the argo plugin
// installed and signed in. Run on the magpie host:
//   MAGPIE_URL=http://127.0.0.1:3425 MAGPIE_KEY=... bun probe/magpie-live-test.mjs
const BASE = (process.env.MAGPIE_URL ?? "http://127.0.0.1:3425").replace(/\/+$/, "");
const MAGPIE_KEY = process.env.MAGPIE_KEY ?? "";
const AUTH_HEADERS = MAGPIE_KEY ? { authorization: `Bearer ${MAGPIE_KEY}` } : {};
const MODELS = [
  "qwen4-35b-a3b-abliterated",
  "gpt-6-astra",
  "aethos-symbiosis-v2",
  "aethos-palamedes",
  "aethos-cerberus",
];
const results = [];

function record(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(JSON.stringify({ test: name, ok, ...detail }));
}

async function collectSse(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let content = "";
  let reasoning = "";
  let usage = null;
  let finish = null;
  let done = false;
  const toolCalls = new Map();
  for (;;) {
    const { done: end, value } = await reader.read();
    if (end) break;
    buffer += decoder.decode(value, { stream: true });
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") {
        done = true;
        continue;
      }
      let event;
      try { event = JSON.parse(data); } catch { continue; }
      const choice = event?.choices?.[0];
      const delta = choice?.delta ?? {};
      if (typeof delta.content === "string") content += delta.content;
      if (typeof delta.reasoning === "string") reasoning += delta.reasoning;
      if (typeof delta.reasoning_content === "string") reasoning += delta.reasoning_content;
      if (choice?.finish_reason) finish = choice.finish_reason;
      if (event?.usage) usage = event.usage;
      for (const tc of delta.tool_calls ?? []) {
        const at = tc.index ?? 0;
        const prev = toolCalls.get(at) ?? { id: "", type: "function", function: { name: "", arguments: "" } };
        if (tc.id) prev.id = tc.id;
        if (tc.type) prev.type = tc.type;
        if (tc.function?.name) prev.function.name += tc.function.name;
        if (tc.function?.arguments) prev.function.arguments += tc.function.arguments;
        toolCalls.set(at, prev);
      }
    }
  }
  return { content, reasoning, usage, finish, done, toolCalls: [...toolCalls.values()] };
}

async function chat(body, { stream = false, timeoutMs = 90000 } = {}) {
  const res = await fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", ...AUTH_HEADERS, ...(stream ? { accept: "text/event-stream" } : {}) },
    body: JSON.stringify({ ...body, ...(stream ? { stream: true } : {}) }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const text = await res.text();
    return { status: res.status, error: text.slice(0, 500) };
  }
  if (stream) return { status: res.status, ...(await collectSse(res)) };
  const json = await res.json();
  const choice = json?.choices?.[0];
  return {
    status: res.status,
    content: choice?.message?.content ?? "",
    reasoning: choice?.message?.reasoning_content ?? choice?.message?.reasoning ?? "",
    finish: choice?.finish_reason,
    usage: json?.usage ?? null,
    toolCalls: choice?.message?.tool_calls ?? [],
  };
}

try {
  const modelsRes = await fetch(`${BASE}/v1/models`, { headers: AUTH_HEADERS, signal: AbortSignal.timeout(15000) });
  const modelsJson = await modelsRes.json();
  const argoModels = (modelsJson?.data ?? []).filter((m) => String(m?.id ?? "").startsWith("argo/")).map((m) => m.id);
  record("models", MODELS.every((m) => argoModels.includes(`argo/${m}`)), { count: argoModels.length, argoModels });

  const plain = await chat({
    model: "argo/qwen4-35b-a3b-abliterated",
    messages: [{ role: "user", content: "Reply with exactly OK." }],
    max_tokens: 64,
  });
  record("nonstream_qwen", plain.status === 200 && typeof plain.content === "string" && plain.content.length > 0, plain);

  const streamed = await chat(
    {
      model: "argo/qwen4-35b-a3b-abliterated",
      messages: [{ role: "user", content: "Reply with exactly OK." }],
      max_tokens: 64,
    },
    { stream: true },
  );
  record(
    "stream_qwen",
    streamed.status === 200 && streamed.done === true && Boolean(streamed.usage) && typeof streamed.content === "string" && streamed.content.length > 0,
    { status: streamed.status, content: streamed.content, reasoningChars: String(streamed.reasoning ?? "").length, finish: streamed.finish, usage: streamed.usage, done: streamed.done, error: streamed.error },
  );

  const toolDef = {
    type: "function",
    function: {
      name: "ping",
      description: "Return the value that was passed in.",
      parameters: {
        type: "object",
        properties: { value: { type: "integer" } },
        required: ["value"],
        additionalProperties: false,
      },
    },
  };
  const toolTurn = await chat(
    {
      model: "argo/qwen4-35b-a3b-abliterated",
      messages: [{ role: "user", content: "Call the ping tool with value 42. Call it now; do not answer in text." }],
      tools: [toolDef],
      tool_choice: "auto",
      max_tokens: 512,
    },
    { stream: true },
  );
  const call = toolTurn.toolCalls?.[0];
  let toolOk = toolTurn.status === 200 && Boolean(call?.function?.name);
  let follow = null;
  if (toolOk) {
    follow = await chat({
      model: "argo/qwen4-35b-a3b-abliterated",
      messages: [
        { role: "user", content: "Call the ping tool with value 42. Call it now; do not answer in text." },
        { role: "assistant", content: null, tool_calls: [call] },
        { role: "tool", tool_call_id: call.id, content: "42" },
      ],
      tools: [toolDef],
      tool_choice: "auto",
      max_tokens: 128,
    });
    toolOk = follow.status === 200 && /42/.test(String(follow.content ?? ""));
  }
  record("tool_roundtrip", toolOk, {
    first: { status: toolTurn.status, finish: toolTurn.finish, call: call ?? null, error: toolTurn.error },
    follow: follow ? { status: follow.status, content: follow.content, finish: follow.finish, error: follow.error } : null,
  });

  for (const model of MODELS.slice(1)) {
    const one = await chat({
      model: `argo/${model}`,
      messages: [{ role: "user", content: "Reply with exactly OK." }],
      max_tokens: 128,
    });
    record(`model_${model}`, one.status === 200 && typeof one.content === "string" && one.content.length > 0, one);
    await new Promise((r) => setTimeout(r, 500));
  }

  const quotasRes = await fetch(`${BASE}/v1/magpie/quotas`, { headers: AUTH_HEADERS, signal: AbortSignal.timeout(20000) });
  const quotas = await quotasRes.json();
  const argoQuota = (quotas?.data ?? []).find((row) => row?.provider === "argo");
  const scout = /scout/i.test(String(argoQuota?.plan ?? ""));
  const expectedWindows = scout ? 4 : 3;
  const sharedWindow = !scout || (argoQuota?.windows ?? []).some((w) => /shared/i.test(String(w?.name ?? "")));
  record("quotas", Boolean(argoQuota) && Array.isArray(argoQuota.windows) && argoQuota.windows.length === expectedWindows && sharedWindow, {
    plan: argoQuota?.plan,
    windows: argoQuota?.windows?.map((w) => ({ name: w.name, used: w.used, remaining: w.remaining, display: w.display, resetsAt: w.resetsAt })),
    error: argoQuota?.error,
  });
} catch (error) {
  record("exception", false, { error: String(error?.stack ?? error) });
}

const failed = results.filter((r) => !r.ok);
console.log(`\nSUMMARY ${results.length - failed.length}/${results.length} passed`);
if (failed.length) {
  console.log("FAILED:", failed.map((f) => f.name).join(", "));
  process.exit(1);
}
