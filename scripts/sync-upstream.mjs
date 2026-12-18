#!/usr/bin/env node
// Sync the per-release Argonaut version and client signing key from upstream.
//
// Upstream rotates CLIENT_SIGNING_KEY each release and sends its package
// version as X-Argonaut-Version / User-Agent. This script reads the latest
// GitHub release, extracts both values, and updates src/argo.mjs.
//
//   node scripts/sync-upstream.mjs --write   # update src/argo.mjs
//   node scripts/sync-upstream.mjs --check   # fail if src/argo.mjs is stale
import { readFile, writeFile } from "node:fs/promises";

const REPO = "Celaris-dev1/Argonaut";
const API = `https://api.github.com/repos/${REPO}`;
const RAW = `https://raw.githubusercontent.com/${REPO}`;
const TARGET = "src/argo.mjs";
const write = process.argv.includes("--write");
const check = process.argv.includes("--check") || !write;
const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "";

const headers = {
  accept: "application/vnd.github+json",
  "user-agent": "magpie-argonaut-sync",
  ...(token ? { authorization: `Bearer ${token}` } : {}),
};

async function get(url, accept = headers.accept) {
  const res = await fetch(url, { headers: { ...headers, accept } });
  const text = await res.text();
  if (!res.ok) throw new Error(`GET ${url} failed: HTTP ${res.status} ${text.slice(0, 200)}`);
  return text;
}

function extract(source, pattern, label) {
  const match = source.match(pattern);
  if (!match) throw new Error(`could not extract ${label} from ${TARGET}`);
  return match[1];
}

const release = JSON.parse(await get(`${API}/releases/latest`));
const tag = typeof release?.tag_name === "string" ? release.tag_name.trim() : "";
if (!tag) throw new Error("upstream release has no tag_name");

const [packageText, sourceText] = await Promise.all([
  get(`${RAW}/${tag}/package.json`, "application/json"),
  get(`${RAW}/${tag}/src/providers/argo.ts`, "text/plain"),
]);
const upstreamVersion = String(JSON.parse(packageText)?.version || "").trim();
if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(upstreamVersion)) {
  throw new Error(`upstream package.json has an invalid version: ${JSON.stringify(upstreamVersion)}`);
}
const signingKey = extract(sourceText, /const\s+CLIENT_SIGNING_KEY\s*=\s*['"]([0-9a-fA-F]{32,128})['"]/, "CLIENT_SIGNING_KEY");

const current = await readFile(TARGET, "utf8");
const currentKey = current.match(/export const SIGNING_KEY = "([^"]+)"/)?.[1] || "";
const next = current
  .replace(/(export const VERSION = )"[^"]*"/, `$1"${upstreamVersion}"`)
  .replace(/(export const SIGNING_KEY = )"[^"]*"/, `$1"${signingKey}"`);

if (!next.includes(`export const VERSION = "${upstreamVersion}"`) || !next.includes(`export const SIGNING_KEY = "${signingKey}"`)) {
  throw new Error(`could not update VERSION/SIGNING_KEY in ${TARGET}`);
}

const stale = next !== current;
console.log(JSON.stringify({ repo: REPO, tag, version: upstreamVersion, signingKeyMatches: signingKey === currentKey, stale }));

if (stale && write) {
  await writeFile(TARGET, next);
  console.log(`updated ${TARGET}`);
}
if (stale && check && !write) {
  console.error(`${TARGET} is stale; run node scripts/sync-upstream.mjs --write`);
  process.exit(1);
}
