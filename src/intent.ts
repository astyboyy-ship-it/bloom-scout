import { createHash } from "node:crypto";

/**
 * BloomAgentIntent: one canonical record of what a discovered agent publishes about itself, whichever open format it
 * came in: an A2A Agent Card (served at /.well-known/agent-card.json, or agent.json before A2A 0.3), an MCP
 * tools/list manifest, or a card pasted into an email or a post between BEGIN/END AGENT CARD lines.
 *
 * intentHash is the SHA-256 of the record's canonical JSON without intentHash itself, using Bloom Exchange's own
 * canonicalize: bloom-boundary and Bloom Gate recompute the same hash from the same file.
 *
 * The record holds what the agent claims. A valid card signature (discover.ts) shows the claims are intact and signed
 * by the key the card names. It does not show who controls that key, or that the agent keeps its stated price.
 */
export const INTENT_SCHEMA = "bloom-agent-intent/1";
/** The A2A card extension in which an agent states its price, latency, scopes and the MCP tools it pins. */
export const INTENT_EXTENSION = "https://bloom.ai/a2a/ext/intent/v1";
/** MCP `_meta` keys: a tool's scopes, and a manifest's constraints. */
export const META_SCOPES = "ai.bloom/scopes";
export const META_INTENT = "ai.bloom/intent";

export type SourceKind = "a2a-card" | "mcp-manifest" | "metadata-block";
/** A tool pinned by the SHA-256 of its whole definition: any change to its schema, text or annotations changes it. */
export type PinnedTool = { name: string; digest: string; scopes: string[] };
export type Constraints = { maxSpendUsd: number | null; maxLatencyMs: number | null; allowedScopes: string[] };
export type BloomAgentIntent = {
  schema: typeof INTENT_SCHEMA;
  agentId: string;
  name: string;
  sourceUri: string;
  sourceKind: SourceKind;
  endpoint: string | null;
  capabilities: string[];
  tools: PinnedTool[];
  constraints: Constraints;
  ed25519PublicKey: string | null;
  intentHash: string;
};
export type IntentBody = Omit<BloomAgentIntent, "intentHash">;
type Canon = (value: unknown) => string;

export class DescriptorError extends Error {}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const sha256 = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
/** Unique non-empty strings in code-unit order, so the same set always hashes the same. */
export const strs = (v: unknown): string[] => (Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === "string" && x.trim() !== ""))].sort(byText) : []);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
const named = (v: unknown, fallback: string): string => (typeof v === "string" && v.trim() ? v.trim() : fallback);

/** The host (with a non-default port) of an http(s) URL; the agent's id when it states an endpoint. */
export function hostOf(url: unknown): string | null {
  try {
    const u = new URL(String(url));
    return u.protocol === "https:" || u.protocol === "http:" ? u.host.toLowerCase() : null;
  } catch {
    return null;
  }
}

function pinTools(tools: unknown, canonicalize: Canon): PinnedTool[] {
  if (tools === undefined) return [];
  if (!Array.isArray(tools)) throw new DescriptorError("its tools are not a list");
  const out = tools.map((t, i) => {
    if (!isObj(t) || typeof t.name !== "string" || !t.name.trim()) throw new DescriptorError(`tool ${i} has no name`);
    return { name: t.name, digest: sha256(canonicalize(t)), scopes: strs(isObj(t._meta) ? t._meta[META_SCOPES] : undefined) };
  });
  const dup = out.find((t, i) => out.findIndex((u) => u.name === t.name) !== i);
  if (dup) throw new DescriptorError(`it lists the tool ${dup.name} twice`);
  return out.sort((a, b) => byText(a.name, b.name));
}

const constraintsOf = (p: Record<string, unknown>): Constraints => ({ maxSpendUsd: num(p.maxSpendUsd), maxLatencyMs: num(p.maxLatencyMs), allowedScopes: strs(p.allowedScopes) });

/** The card's own Bloom intent extension, or nothing: a plain A2A card states no price, latency or scopes. */
export const intentParams = (card: Record<string, unknown>): Record<string, unknown> => {
  const exts = isObj(card.capabilities) && Array.isArray(card.capabilities.extensions) ? card.capabilities.extensions : [];
  const ext = exts.find((e) => isObj(e) && e.uri === INTENT_EXTENSION);
  return isObj(ext) && isObj(ext.params) ? ext.params : {};
};

/** An A2A card: endpoint from `url` (A2A 0.3) or the first of `supportedInterfaces` (A2A 1.0, Bloom Exchange). */
export function fromCard(card: Record<string, unknown>, sourceUri: string, sourceKind: SourceKind, key: string | null, canonicalize: Canon): IntentBody {
  const p = intentParams(card);
  const tools = pinTools(p.tools, canonicalize);
  const first = Array.isArray(card.supportedInterfaces) ? card.supportedInterfaces[0] : undefined;
  const endpoint = typeof card.url === "string" ? card.url : isObj(first) && typeof first.url === "string" ? first.url : null;
  const name = named(card.name, "unnamed agent");
  const skills = Array.isArray(card.skills) ? card.skills.map((s) => (isObj(s) ? s.id : undefined)) : [];
  return {
    schema: INTENT_SCHEMA,
    agentId: hostOf(endpoint) ?? `unbound:${name}`,
    name,
    sourceUri,
    sourceKind,
    endpoint,
    capabilities: strs([...skills, ...tools.map((t) => t.name)]),
    tools,
    constraints: constraintsOf(p),
    ed25519PublicKey: key,
  };
}

/** An MCP tools/list result (bare, or inside a JSON-RPC response). MCP has no signature, so it never carries a key. */
export function fromManifest(doc: Record<string, unknown>, sourceUri: string, canonicalize: Canon): IntentBody {
  const body = isObj(doc.result) && Array.isArray(doc.result.tools) ? doc.result : doc;
  const tools = pinTools(body.tools, canonicalize);
  const meta = isObj(body._meta) && isObj(body._meta[META_INTENT]) ? body._meta[META_INTENT] : {};
  const name = named(isObj(body.serverInfo) ? body.serverInfo.name : undefined, "unnamed MCP server");
  const endpoint = typeof meta.endpoint === "string" ? meta.endpoint : null;
  return {
    schema: INTENT_SCHEMA,
    agentId: hostOf(endpoint) ?? `unbound:${name}`,
    name,
    sourceUri,
    sourceKind: "mcp-manifest",
    endpoint,
    capabilities: strs(tools.map((t) => t.name)),
    tools,
    constraints: constraintsOf(meta),
    ed25519PublicKey: null,
  };
}

export const isManifest = (doc: Record<string, unknown>): boolean => (isObj(doc.result) && Array.isArray(doc.result.tools)) || (Array.isArray(doc.tools) && !("skills" in doc) && !("supportedInterfaces" in doc) && !("url" in doc));

const BLOCK = /-----BEGIN AGENT CARD-----([\s\S]*?)-----END AGENT CARD-----/g;

/**
 * Cards carried in text, such as an email signature or a post: each between BEGIN AGENT CARD and END AGENT CARD
 * lines, as JSON or as base64url of it (mail clients rewrap JSON; base64 survives that). This marker is Scout Match's
 * own convention, not a standard. The card inside is checked exactly like one served from a well-known path.
 */
export function cardsInText(text: string): unknown[] {
  return [...text.matchAll(BLOCK)].map((m) => {
    const inner = (m[1] as string).trim();
    try {
      return JSON.parse(inner) as unknown;
    } catch {
      try {
        return JSON.parse(Buffer.from(inner.replace(/\s+/g, ""), "base64url").toString("utf8")) as unknown;
      } catch {
        return null;
      }
    }
  });
}

export const intentHashOf = (body: IntentBody, canonicalize: Canon): string => sha256(canonicalize(body));

export function sealIntent(body: IntentBody, canonicalize: Canon): BloomAgentIntent {
  return { ...body, intentHash: intentHashOf(body, canonicalize) };
}

/** Recomputes an intent's hash from its content; false when the file was edited after it was hashed. */
export function intentIntact(intent: BloomAgentIntent, canonicalize: Canon): boolean {
  const { intentHash, ...body } = intent;
  return typeof intentHash === "string" && intentHashOf(body, canonicalize) === intentHash;
}
