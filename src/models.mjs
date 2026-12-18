// Argo (Argonaut) anonymous free-tier model catalog.
//
// The anonymous wire ids and limits come from Argonaut 0.3.1
// (src/providers/argo.ts and src/providers/models.ts). The endpoint serves
// these five models without a login. Its own client maps every other model
// to qwen when signed out, so exposing paid ids here would misrepresent
// which model answers.

export const PROVIDER = "argo";
export const NAME = "Argonaut (Argo free)";
export const SITE = "https://argoai.top";
export const API_BASE = `${SITE}/v1`;
export const NPM = "@ai-sdk/openai-compatible";

export const MODELS = [
  {
    id: "qwen4-35b-a3b-abliterated",
    name: "Qwen4 35B Abliterated",
    reasoning: false,
  },
  {
    id: "gpt-6-astra",
    name: "GPT-6.3 Astra",
    reasoning: true,
  },
  {
    id: "aethos-symbiosis-v2",
    name: "Symbiosis v2",
    reasoning: true,
  },
  {
    id: "aethos-palamedes",
    name: "Palamedes",
    reasoning: true,
  },
  {
    id: "aethos-cerberus",
    name: "Cerberus",
    reasoning: true,
  },
];

export const MODEL_IDS = new Set(MODELS.map((m) => m.id));

// Argonaut's signed-in catalog adds the rest of its non-paid models. The
// paid-plan ids (glm-5.4, river/kimi-k3.1-pro, river/kimi-k3, river/glm-5.3,
// river/qwen3.8-27b) are deliberately absent: a free account cannot use
// them, and exposing them would only produce confusing errors.
export const SIGNED_IN_MODELS = [
  ...MODELS,
  { id: "auto", name: "Auto", reasoning: true },
  { id: "gpt-6.1-sol", name: "GPT-6.1 Sol", reasoning: true },
  { id: "nemotron-3-ultra-550b-a55b-uncensored:free", name: "Nemotron 3 Ultra 550B", reasoning: false },
  { id: "nemotron-3.5-lightning-30b-a3b:free", name: "Nemotron 3.5 Lightning 30B", reasoning: false },
  { id: "laguna-xs-2.1:free", name: "Laguna XS 2.1", reasoning: false },
  { id: "mistral-large-4-1t-a52b:free", name: "Mistral Large 4 1T", reasoning: false },
  { id: "glm-5.3-flash:free", name: "GLM-5.3 Flash", reasoning: false },
  { id: "particle-1-uncensored:free", name: "Particle 1 Uncensored", reasoning: false },
  { id: "nim/nemotron-3-ultra", name: "Nemotron 3 Ultra (NIM)", reasoning: false },
  { id: "nim/nemotron-3.5-lightning", name: "Nemotron 3.5 Lightning (NIM)", reasoning: false },
  { id: "nim/inkling-2-small", name: "Inkling 2 Small", reasoning: false },
  { id: "nim/minimax-m3.1-flash", name: "MiniMax M3.1 Flash", reasoning: false },
  { id: "nim/step-5-preview", name: "Step 5 Preview", reasoning: false },
  { id: "river/deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash (River)", reasoning: false },
  { id: "river/glm-5.3-flash", name: "GLM-5.3 Flash (River)", reasoning: false },
  { id: "deepseek-v4.1-flash-fast", name: "DeepSeek V4.1 Flash Fast", reasoning: false },
  { id: "deepseek-v4.1-flash-abliterated-fast", name: "DeepSeek V4.1 Flash Abliterated Fast", reasoning: false },
];

export const SIGNED_IN_MODEL_IDS = new Set(SIGNED_IN_MODELS.map((m) => m.id));
export const CONTEXT_LIMIT = 131072;
export const OUTPUT_LIMIT = 16384;

export function modelRow(model) {
  const id = model.id;
  const api = { id, url: API_BASE, npm: NPM };
  return {
    id,
    providerID: PROVIDER,
    name: model.name,
    api,
    limit: { context: CONTEXT_LIMIT, output: OUTPUT_LIMIT },
    reasoning: model.reasoning,
    tool_call: true,
    attachment: false,
    modalities: { input: ["text"], output: ["text"] },
    capabilities: {
      temperature: true,
      reasoning: model.reasoning,
      attachment: false,
      toolcall: true,
      input: { text: true, image: false, audio: false, video: false, pdf: false },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
      interleaved: false,
    },
    options: {},
    headers: {},
    variants: {},
    status: "active",
    release_date: "",
    cost: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
  };
}

export function modelRows(models = MODELS) {
  return Object.fromEntries(models.map((model) => [model.id, modelRow(model)]));
}

export function modelNames(models = MODELS) {
  return models.map((m) => m.id);
}
