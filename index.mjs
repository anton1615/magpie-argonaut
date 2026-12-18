// Argonaut's built-in free (no login) quota as a magpie provider plugin.
//
// The anonymous path is OpenAI-compatible chat completions with a per-install
// 32-hex device id, a fresh timestamp/HMAC signature over the exact body,
// a session id, and a non-empty tools array. See probe/argo-probe.mjs for the
// empirical contract and README.md for the observed behavior.
import {
  ANON_TOKEN,
  REFRESH_LEAD_MS,
  SESSION_HEADER,
  ArgoPluginError,
  createSerialQueue,
  deviceFile,
  deviceOf,
  ensureDeviceId,
  fetchAccount,
  forwardChat,
  freshDeviceId,
  isOAuth,
  normalizeSession,
  refreshToken,
  startDeviceFlow,
  usageOf,
  waitForDeviceToken,
} from "./src/argo.mjs";
import { API_BASE, MODELS, NAME, NPM, PROVIDER, SIGNED_IN_MODELS, modelRows } from "./src/models.mjs";

export function createPlugin({ fetchImpl = globalThis.fetch, env = process.env } = {}) {
  const queue = createSerialQueue();
  const rows = modelRows();
  const signedRows = modelRows(SIGNED_IN_MODELS);

  const plugin = {
    async config(cfg) {
      cfg.provider ??= {};
      const provider = cfg.provider[PROVIDER] ?? {};
      provider.name ??= NAME;
      provider.npm ??= NPM;
      provider.api ??= API_BASE;
      provider.models = { ...rows, ...(provider.models ?? {}) };
      cfg.provider[PROVIDER] = provider;
    },

    provider: {
      id: PROVIDER,
      async models(provider, { auth } = {}) {
        if (!auth) return provider.models;
        return isOAuth(auth) ? signedRows : rows;
      },
    },

    auth: {
      provider: PROVIDER,
      single: false,
      maxConcurrency: 1,
      refreshLead: REFRESH_LEAD_MS,
      methods: [
        {
          type: "api",
          keyless: true,
          label: "Argonaut free quota (device id generated automatically)",
          placeholder: "generated device id",
          async authorize() {
            const key = await ensureDeviceId(env);
            return { type: "success", key, accountId: "anonymous" };
          },
        },
        {
          type: "oauth",
          label: "Argonaut account (free Scout, device code)",
          async authorize(_inputs, { signal } = {}) {
            // Each signed-in account gets its own device id when added, so
            // multiple Scout accounts do not share the per-device lock.
            const device = freshDeviceId();
            const flow = await startDeviceFlow({ device, fetchImpl, signal });
            return {
              url: flow.verifyUrl,
              method: "auto",
              instructions: `Open ${flow.verifyUrl} and enter the code ${flow.userCode}. This continues automatically after you approve.`,
              async callback(_code, opts = {}) {
                try {
                  const polled = await waitForDeviceToken({
                    device,
                    deviceCode: flow.deviceCode,
                    interval: flow.interval,
                    expiresIn: flow.expiresIn,
                    fetchImpl,
                    signal: opts?.signal,
                  });
                  let account;
                  try {
                    account = await fetchAccount({ device, token: polled.token, fetchImpl, signal: opts?.signal });
                  } catch {
                    account = undefined;
                  }
                  const email =
                    typeof account?.email === "string"
                      ? account.email
                      : typeof account?.user?.email === "string"
                        ? account.user.email
                        : "";
                  const name = typeof account?.name === "string" ? account.name : "";
                  const plan = typeof account?.plan === "string" ? account.plan : polled.plan;
                  return {
                    type: "success",
                    refresh: polled.token,
                    access: polled.token,
                    expires: polled.expiresAt,
                    accountId: email || name || `Argo ${device.slice(0, 8)}`,
                    ...(plan ? { plan } : {}),
                    ...(email ? { email } : {}),
                    device,
                  };
                } catch (error) {
                  return { type: "failed", error: String(error?.message ?? error).slice(0, 500) };
                }
              },
            };
          },
        },
      ],
      async refresh(auth) {
        if (!isOAuth(auth)) return undefined;
        try {
          const device = await deviceOf(auth, env);
          const renewed = await refreshToken({ device, token: auth.access, fetchImpl });
          return { access: renewed.token, refresh: renewed.token, expires: renewed.expiresAt };
        } catch (error) {
          if (error?.status === 401 || error?.status === 403) {
            error.signIn = "expired";
          } else {
            error.signIn ??= "kept";
          }
          throw error;
        }
      },
      async loader(getAuth) {
        return {
          baseURL: API_BASE,
          apiKey: ANON_TOKEN,
          async fetch(input, init) {
            const request = new Request(input, init);
            return forwardChat(request, {
              getAuth,
              env,
              queue,
              fetchImpl,
            });
          },
        };
      },
      async usage(getAuth) {
        let auth;
        try {
          auth = await getAuth();
          const device = await deviceOf(auth, env);
          return await usageOf(device, { fetchImpl, token: isOAuth(auth) ? auth.access : undefined });
        } catch (error) {
          const expired = isOAuth(auth) && (error?.status === 401 || error?.status === 403);
          return { error: error?.message ?? String(error), windows: [], ...(expired ? { signIn: "expired" } : {}) };
        }
      },
    },

    "chat.headers": async (input, output) => {
      const providerID = input?.model?.providerID ?? input?.provider?.info?.id;
      if (providerID !== PROVIDER) return;
      const session = normalizeSession(typeof input?.sessionID === "string" ? input.sessionID : "");
      output.headers[SESSION_HEADER] = session;
    },
  };

  return plugin;
}

export const ArgoPlugin = async (_input, options = {}) =>
  createPlugin({
    fetchImpl: options?.fetchImpl ?? globalThis.fetch,
    env: options?.env ?? process.env,
  });

export const _internal = { createPlugin, deviceFile, ArgoPluginError };

export default { id: PROVIDER, server: ArgoPlugin };
