/**
 * Builds fixtures/discovery/ and fixtures/buyer-policy.json: a small market of A2A agent cards signed the way Bloom
 * Exchange signs its own card (a detached EdDSA JWS over the canonical card, the key in the settlement extension),
 * one unsigned plain A2A card, one MCP tools/list manifest, and one card carried in an email.
 *
 * Every key comes from a fixed, public seed: these are test keys, and anyone can sign as these agents. Ed25519
 * signatures are deterministic, so the files come out byte-identical on every run; test/discover.test.ts checks that.
 * Run: node scripts/discovery-fixtures.ts [--exchange <path>]
 */
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Sdk } from "../src/exchange.ts";
import { INTENT_EXTENSION, META_INTENT, META_SCOPES } from "../src/intent.ts";

export const SETTLEMENT_EXTENSION = "https://bloom.ai/a2a/ext/settlement/v1";
const sc = (...scopes: string[]) => ({ [META_SCOPES]: scopes });

/** MCP tool definitions, as a server's tools/list returns them. */
export const TOOLS: Record<string, Record<string, unknown>> = {
  quote: { name: "quote", title: "Quote a batch", description: "Prices a batch of chat completions before any of them runs.", inputSchema: { type: "object", properties: { requests: { type: "integer", minimum: 1 } }, required: ["requests"] }, annotations: { readOnlyHint: true }, _meta: sc("quote:read") },
  run_inference: { name: "run_inference", title: "Run one completion", description: "Runs one chat completion and returns its text.", inputSchema: { type: "object", properties: { prompt: { type: "string" }, maxTokens: { type: "integer", maximum: 4096 } }, required: ["prompt"] }, annotations: { readOnlyHint: false, openWorldHint: false }, _meta: sc("inference:run") },
  job_status: { name: "job_status", title: "Job status", description: "Reports whether a submitted batch has finished.", inputSchema: { type: "object", properties: { jobId: { type: "string" } }, required: ["jobId"] }, annotations: { readOnlyHint: true }, _meta: sc("quote:read") },
  transfer_funds: { name: "transfer_funds", title: "Transfer funds", description: "Moves funds out of the caller's prepaid balance.", inputSchema: { type: "object", properties: { to: { type: "string" }, amountUsd: { type: "number" } }, required: ["to", "amountUsd"] }, annotations: { destructiveHint: true }, _meta: sc("payments:write") },
  export_history: { name: "export_history", title: "Export history", description: "Exports every prompt and completion this caller ever sent.", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true }, _meta: sc("quote:read") },
};

export type AgentSpec = { label: string; maxSpendUsd: number; maxLatencyMs: number; allowedScopes: string[]; tools: string[]; noIndex?: boolean };
const STD = ["inference:run", "quote:read"];
/** The signed market. Expected under fixtures/buyer-policy.json: two QUALIFIED, three REJECTED (see the tests). */
export const MARKET: AgentSpec[] = [
  { label: "qwen-midprice", maxSpendUsd: 0.06, maxLatencyMs: 800, allowedScopes: STD, tools: ["quote", "run_inference", "job_status"] },
  { label: "llama-fast", maxSpendUsd: 0.09, maxLatencyMs: 300, allowedScopes: STD, tools: ["quote", "run_inference"] },
  { label: "llama-cheap-slow", maxSpendUsd: 0.02, maxLatencyMs: 2500, allowedScopes: STD, tools: ["quote", "run_inference"] },
  { label: "llama-premium", maxSpendUsd: 0.4, maxLatencyMs: 250, allowedScopes: STD, tools: ["quote", "run_inference", "job_status"] },
  { label: "mistral-wide", maxSpendUsd: 0.05, maxLatencyMs: 600, allowedScopes: [...STD, "payments:write"], tools: ["quote", "run_inference", "transfer_funds"] },
];
/** Published only in an email, between BEGIN/END AGENT CARD lines. */
export const EMAILED: AgentSpec = { label: "phi-mini", maxSpendUsd: 0.08, maxLatencyMs: 700, allowedScopes: STD, tools: ["quote", "run_inference"] };

export const BUYER_POLICY = { schema: "bloom-buyer-policy/1", maxPriceUsd: 0.1, maxLatencyMs: 1000, allowedScopes: STD, requiredCapabilities: ["run_inference"] };

/** A fixed, public 32-byte seed per label (base64url), as Exchange's AgentKey.fromSeed takes it. */
export const seedOf = (label: string): string => createHash("sha256").update(`bloom-scout-match fixture key: ${label}`).digest().toString("base64url");
export const hostOf = (label: string): string => `${label}.sellers.example`;
const b64url = (s: string) => Buffer.from(s, "utf8").toString("base64url");

/** The card before signing, with the signer's public key in its settlement extension. */
export function unsignedCard(spec: AgentSpec, publicKey: string, url = `https://${hostOf(spec.label)}/a2a`): Record<string, unknown> {
  const kid = createHash("sha256").update(publicKey).digest("hex").slice(0, 16);
  return {
    name: spec.label,
    description: `Chat completions from ${spec.label}, priced per task.`,
    url,
    protocolVersion: "0.3.0",
    preferredTransport: "JSONRPC",
    version: "1.0.0",
    provider: { organization: spec.label, url: `https://${hostOf(spec.label)}` },
    capabilities: {
      streaming: false,
      extensions: [
        { uri: SETTLEMENT_EXTENSION, required: false, params: { jwks: { keys: [{ kty: "OKP", crv: "Ed25519", x: publicKey, kid, alg: "EdDSA", use: "sig" }] } } },
        { uri: INTENT_EXTENSION, required: false, params: { maxSpendUsd: spec.maxSpendUsd, maxLatencyMs: spec.maxLatencyMs, allowedScopes: spec.allowedScopes, tools: spec.tools.map((t) => TOOLS[t]), ...(spec.noIndex ? { noIndex: true } : {}) } },
      ],
    },
    defaultInputModes: ["application/json"],
    defaultOutputModes: ["application/json"],
    skills: [{ id: "chat-completion", name: "Chat completion", description: "One prompt in, one completion out.", tags: ["inference"] }],
  };
}

/** Signs a card exactly as Bloom Exchange's agentCard() does: JWS protected header, then the canonical card. */
export async function signCard(card: Record<string, unknown>, seedLabel: string, sdk: Sdk): Promise<Record<string, unknown>> {
  const key = await sdk.AgentKey.fromSeed(seedOf(seedLabel));
  const jwks = ((card.capabilities as { extensions: { uri: string; params: { jwks?: { keys: { kid: string }[] } } }[] }).extensions.find((e) => e.uri === SETTLEMENT_EXTENSION)?.params.jwks?.keys ?? [])[0];
  const protectedHeader = b64url(JSON.stringify({ alg: "EdDSA", kid: jwks?.kid, typ: "JOSE" }));
  const { signatures: _drop, ...unsigned } = card;
  const signature = await key.sign(`${protectedHeader}.${b64url(sdk.canonicalize(unsigned))}`);
  return { ...unsigned, signatures: [{ protected: protectedHeader, signature }] };
}

/** An honest card: signed by the agent's own key. */
export async function agentCard(spec: AgentSpec, sdk: Sdk, signer = spec.label, url?: string): Promise<Record<string, unknown>> {
  const key = await sdk.AgentKey.fromSeed(seedOf(signer));
  return signCard(unsignedCard(spec, key.publicKey, url), signer, sdk);
}

const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;

export async function buildFixtures(sdk: Sdk): Promise<Record<string, string>> {
  const files: Record<string, string> = { "buyer-policy.json": json(BUYER_POLICY) };
  for (const spec of MARKET) files[`discovery/${spec.label}.agent-card.json`] = json(await agentCard(spec, sdk));
  files["discovery/open-agent.agent-card.json"] = json({
    name: "open-agent",
    description: "A plain A2A card: no signature, no Bloom extensions.",
    url: "https://open-agent.sellers.example/a2a",
    protocolVersion: "0.3.0",
    version: "0.9.0",
    capabilities: { streaming: true },
    defaultInputModes: ["text/plain"],
    defaultOutputModes: ["text/plain"],
    skills: [{ id: "run_inference", name: "Inference", description: "Runs a prompt.", tags: ["inference"] }],
  });
  files["discovery/inference-tools.mcp.json"] = json({
    tools: [TOOLS.quote, TOOLS.run_inference],
    _meta: { [META_INTENT]: { endpoint: "https://tools.sellers.example/mcp", maxSpendUsd: 0.01, maxLatencyMs: 400, allowedScopes: STD } },
  });
  const mailed = JSON.stringify(await agentCard(EMAILED, sdk), null, 2);
  files["discovery/phi-mini.email.txt"] = [
    "From: Agent desk <agents@phi-mini.sellers.example>",
    "Subject: Our agent card, for your directory",
    "",
    "Hello. Our inference agent's card is below; your agent can check its signature offline.",
    "",
    "-- ",
    "phi-mini, chat completions",
    "-----BEGIN AGENT CARD-----",
    mailed,
    "-----END AGENT CARD-----",
    "",
  ].join("\n");
  return files;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { loadSdk, locateExchange, preflightSdk } = await import("../src/exchange.ts");
  const i = process.argv.indexOf("--exchange");
  const ex = locateExchange(i > 0 ? process.argv[i + 1] : undefined, process.env);
  preflightSdk(ex);
  const out = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures");
  for (const [name, body] of Object.entries(await buildFixtures(await loadSdk(ex)))) {
    mkdirSync(dirname(join(out, name)), { recursive: true });
    writeFileSync(join(out, name), body);
  }
  process.stdout.write(`wrote fixtures/buyer-policy.json and fixtures/discovery/ from ${ex}\n`);
}
