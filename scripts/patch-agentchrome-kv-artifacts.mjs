import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function replaceOnce(source, oldText, newText, label) {
  const first = source.indexOf(oldText);
  if (first < 0) throw new Error("Expected upstream " + label + " block was not found.");
  if (source.indexOf(oldText, first + oldText.length) >= 0) throw new Error("Upstream " + label + " block appeared more than once.");
  return source.slice(0, first) + newText + source.slice(first + oldText.length);
}

const tick = String.fromCharCode(96);
const idTemplate = "a/" + "$" + "{id}";

export function patchEnv(source) {
  return replaceOnce(source, "  ARTIFACTS: R2Bucket;\n", "", "R2 environment binding");
}

export function patchIndex(source) {
  source = replaceOnce(source, "const MAX_ARTIFACT_BYTES = 95 * 1024 * 1024;", "const MAX_ARTIFACT_BYTES = 20 * 1024 * 1024;", "artifact size limit");

  const oldUpload = [
    "  await env.ARTIFACTS.put(" + tick + idTemplate + tick + ", request.body, {",
    "    httpMetadata: { contentType, contentDisposition },",
    "    customMetadata: { accountId: p.accountId, name, expiresAt: String(expiresAt) },",
    "  });",
  ].join("\n");
  const newUpload = [
    "  const body = await request.arrayBuffer();",
    '  if (body.byteLength > MAX_ARTIFACT_BYTES) return err(413, "Artifact too large");',
    '  await env.OAUTH_KV.put("artifact:" + id, body, {',
    "    expirationTtl: Math.floor(ARTIFACT_TTL_MS / 1000),",
    "    metadata: { accountId: p.accountId, name, expiresAt: String(expiresAt), contentType, contentDisposition },",
    "  });",
  ].join("\n");
  source = replaceOnce(source, oldUpload, newUpload, "R2 artifact upload");

  const oldGet = [
    "async function handleArtifactGet(id: string, env: Env): Promise<Response> {",
    "  const obj = await env.ARTIFACTS.get(" + tick + idTemplate + tick + ");",
    '  if (!obj) return err(404, "Not found or expired");',
    '  if (Number(obj.customMetadata?.expiresAt ?? 0) < Date.now()) return err(410, "Expired");',
    "  const headers = new Headers();",
    "  obj.writeHttpMetadata(headers);",
    '  headers.set("cache-control", "private, max-age=3600");',
    '  headers.set("content-security-policy", "sandbox");',
    '  headers.set("x-content-type-options", "nosniff");',
    "  return new Response(obj.body, { headers });",
    "}",
  ].join("\n");
  const newGet = [
    "async function handleArtifactGet(id: string, env: Env): Promise<Response> {",
    '  const result = await env.OAUTH_KV.getWithMetadata("artifact:" + id, "arrayBuffer");',
    '  if (!result.value) return err(404, "Not found or expired");',
    "  const metadata = (result.metadata ?? {}) as { expiresAt?: string; contentType?: string; contentDisposition?: string };",
    '  if (Number(metadata.expiresAt ?? 0) < Date.now()) return err(410, "Expired");',
    "  const headers = new Headers();",
    '  headers.set("content-type", metadata.contentType ?? "application/octet-stream");',
    '  headers.set("content-disposition", metadata.contentDisposition ?? "attachment");',
    '  headers.set("cache-control", "private, max-age=3600");',
    '  headers.set("content-security-policy", "sandbox");',
    '  headers.set("x-content-type-options", "nosniff");',
    "  return new Response(result.value, { headers });",
    "}",
  ].join("\n");
  source = replaceOnce(source, oldGet, newGet, "R2 artifact download");

  if (source.includes("ARTIFACTS") || source.includes("R2Bucket")) throw new Error("R2 references remain in the patched server entry point.");
  return source;
}

function selfTest() {
  const env = patchEnv("export interface Env {\n  OAUTH_KV: KVNamespace;\n  ARTIFACTS: R2Bucket;\n}\n");
  const oldUpload = [
    "  await env.ARTIFACTS.put(" + tick + idTemplate + tick + ", request.body, {",
    "    httpMetadata: { contentType, contentDisposition },",
    "    customMetadata: { accountId: p.accountId, name, expiresAt: String(expiresAt) },",
    "  });",
  ].join("\n");
  const oldGet = [
    "async function handleArtifactGet(id: string, env: Env): Promise<Response> {",
    "  const obj = await env.ARTIFACTS.get(" + tick + idTemplate + tick + ");",
    '  if (!obj) return err(404, "Not found or expired");',
    '  if (Number(obj.customMetadata?.expiresAt ?? 0) < Date.now()) return err(410, "Expired");',
    "  const headers = new Headers();",
    "  obj.writeHttpMetadata(headers);",
    '  headers.set("cache-control", "private, max-age=3600");',
    '  headers.set("content-security-policy", "sandbox");',
    '  headers.set("x-content-type-options", "nosniff");',
    "  return new Response(obj.body, { headers });",
    "}",
  ].join("\n");
  const index = patchIndex(["const MAX_ARTIFACT_BYTES = 95 * 1024 * 1024;", oldUpload, oldGet].join("\n"));
  if (env.includes("ARTIFACTS") || env.includes("R2Bucket")) throw new Error("KV artifact patch self-test failed for env.ts.");
  if (!index.includes("const MAX_ARTIFACT_BYTES = 20 * 1024 * 1024;")) throw new Error("KV artifact patch self-test failed for size cap.");
  if (!index.includes('env.OAUTH_KV.put("artifact:" + id')) throw new Error("KV artifact patch self-test failed for upload.");
  if (!index.includes('getWithMetadata("artifact:" + id, "arrayBuffer")')) throw new Error("KV artifact patch self-test failed for download.");
  if (index.includes("ARTIFACTS")) throw new Error("KV artifact patch self-test left an R2 reference.");
  console.log("Agent Chrome KV artifact patch self-test passed.");
}

if (process.argv.includes("--self-test")) {
  selfTest();
} else {
  const root = process.argv[2];
  if (!root) throw new Error("Usage: node scripts/patch-agentchrome-kv-artifacts.mjs <agentchrome-source-directory>");
  const envPath = join(root, "packages/server/src/env.ts");
  const indexPath = join(root, "packages/server/src/index.ts");
  writeFileSync(envPath, patchEnv(readFileSync(envPath, "utf8")));
  writeFileSync(indexPath, patchIndex(readFileSync(indexPath, "utf8")));
  console.log("Patched pinned Agent Chrome to use Workers KV for artifacts (7-day TTL, 20 MiB maximum).");
}
