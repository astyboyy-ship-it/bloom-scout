import { createHash } from "node:crypto";
import type { Discovered, Signature, Unreadable } from "./discover.ts";
import { strs, type SourceKind } from "./intent.ts";

/**
 * Qualification of discovered agents against hard buyer limits. No model is asked anything: every verdict is a
 * comparison of numbers, sets and keys, recorded as a reason code with the facts it compared, so the same inputs
 * always give the same memo, byte for byte, and anyone can recompute it.
 */
export const POLICY_SCHEMA = "bloom-buyer-policy/1";
export const MEMO_SCHEMA = "bloom-qualification-memo/1";

export type BuyerPolicy = {
  schema: typeof POLICY_SCHEMA;
  /** The most one task may cost, in USD. */
  maxPriceUsd: number;
  /** The slowest stated latency accepted, in milliseconds. */
  maxLatencyMs: number;
  /** Every scope the agent or any of its tools asks for must be one of these. */
  allowedScopes: string[];
  requiredCapabilities: string[];
  /** agentId to the only Ed25519 public key accepted for it. */
  trustedKeys: Record<string, string>;
};

/** In the order they are checked. A candidate is rejected for every code that applies, not only the first. */
export const CODES = {
  CARD_UNSIGNED: "the card carries no signature",
  KEY_MISSING: "no Ed25519 key is published to check a signature against (an MCP manifest never carries one)",
  SIGNATURE_INVALID: "the card's signature does not verify under the key it names",
  KEY_NOT_TRUSTED: "the policy pins another key for this agent",
  KEY_CHANGED: "the registry holds another key for this agent, from an earlier discovery",
  STALE_EPOCH: "the card is signed with a key this agent was retired from (a rotation or revocation): a replay of an old identity",
  KEY_REVOKED: "the registry revoked this agent's key, and no rotation has pinned a new one",
  KEY_CONFLICT: "another source in this run names the same agent with another key",
  ORIGIN_MISMATCH: "a card fetched from the web names an endpoint that is neither on the host that served it nor on a subdomain of it",
  CONSTRAINT_UNSTATED: "no price or no latency is stated, so it cannot be checked",
  PRICE_OVER_CAP: "maxSpendUsd is over the policy's maxPriceUsd",
  LATENCY_OVER_SLA: "maxLatencyMs is over the policy's maxLatencyMs",
  SCOPE_NOT_ALLOWED: "the agent or one of its tools asks for a scope the policy does not allow",
  CAPABILITY_MISSING: "a capability the policy requires is not offered",
} as const;
export type Code = keyof typeof CODES;
/** Codes about who the agent is. An agent rejected for one of these is never written to the registry. */
export const IDENTITY_CODES: Code[] = ["CARD_UNSIGNED", "KEY_MISSING", "SIGNATURE_INVALID", "KEY_NOT_TRUSTED", "KEY_CHANGED", "STALE_EPOCH", "KEY_REVOKED", "KEY_CONFLICT", "ORIGIN_MISMATCH"];
/** What the registry knows of one agent's keys (see registry.ts). */
export type KeyState = { key: string | null; epoch: number; revoked: boolean; retired: string[] };

const hostname = (uri: string): string | null => {
  try {
    return new URL(uri).hostname.toLowerCase();
  } catch {
    return null;
  }
};
/**
 * The endpoint is on the host that served the card, or on a subdomain of it: a card on example.com may name
 * api.example.com. Never the other way: on shared hosting a subdomain's tenant does not speak for the parent domain.
 * Ports are ignored.
 */
export const servedBy = (served: string, endpoint: string): boolean => endpoint === served || endpoint.endsWith(`.${served}`);

export type Reason = { code: Code } & Record<string, unknown>;
export type Candidate = {
  status: "QUALIFIED" | "REJECTED";
  rank: number | null;
  agentId: string;
  name: string;
  sourceUri: string;
  sourceKind: SourceKind;
  intentHash: string;
  signature: Signature;
  maxSpendUsd: number | null;
  maxLatencyMs: number | null;
  reasons: Reason[];
};
export type QualificationMemo = {
  schema: typeof MEMO_SCHEMA;
  inspection: "zero-thought-deterministic";
  policySha256: string;
  /** The registry head the key checks were made against (null: no registry). */
  registryHead: string | null;
  candidates: Candidate[];
  unreadable: Unreadable[];
  selected: { agentId: string; intentHash: string } | null;
  memoHash: string;
};

export class PolicyError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`the buyer policy has ${problems.length} problem${problems.length > 1 ? "s" : ""}`);
    this.problems = problems;
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const PUBKEY = /^[A-Za-z0-9_-]{43}$/;

/** Every problem with its JSON path. Unknown fields are errors: a typo must not quietly loosen a limit. */
export function parseBuyerPolicy(v: unknown): BuyerPolicy {
  if (!isObj(v)) throw new PolicyError(["$: expected a JSON object"]);
  const p: string[] = [];
  const known = ["schema", "maxPriceUsd", "maxLatencyMs", "allowedScopes", "requiredCapabilities", "trustedKeys"];
  for (const k of Object.keys(v)) if (!known.includes(k)) p.push(`$.${k}: unknown field`);
  if (v.schema !== POLICY_SCHEMA) p.push(`$.schema: expected "${POLICY_SCHEMA}"`);
  for (const k of ["maxPriceUsd", "maxLatencyMs"]) if (typeof v[k] !== "number" || !Number.isFinite(v[k]) || (v[k] as number) < 0) p.push(`$.${k}: a number, 0 or more`);
  const list = (k: string, required: boolean) => {
    if (v[k] === undefined && !required) return;
    if (!Array.isArray(v[k]) || (v[k] as unknown[]).some((x) => typeof x !== "string" || !x.trim())) p.push(`$.${k}: a list of non-empty strings`);
  };
  list("allowedScopes", true);
  list("requiredCapabilities", false);
  if (v.trustedKeys !== undefined && (!isObj(v.trustedKeys) || Object.values(v.trustedKeys).some((k) => typeof k !== "string" || !PUBKEY.test(k)))) p.push("$.trustedKeys: an object of agentId to Ed25519 public key (43 base64url characters)");
  if (p.length) throw new PolicyError(p);
  return { schema: POLICY_SCHEMA, maxPriceUsd: v.maxPriceUsd as number, maxLatencyMs: v.maxLatencyMs as number, allowedScopes: strs(v.allowedScopes), requiredCapabilities: strs(v.requiredCapabilities), trustedKeys: (v.trustedKeys as Record<string, string>) ?? {} };
}

function reasonsFor(d: Discovered, all: Discovered[], policy: BuyerPolicy, pinned: Map<string, string>, keys: Map<string, KeyState> | undefined): Reason[] {
  const r: Reason[] = [];
  const i = d.intent;
  if (d.signature === "absent" && i.sourceKind !== "mcp-manifest") r.push({ code: "CARD_UNSIGNED" });
  if (d.signature === "no-key" || i.sourceKind === "mcp-manifest") r.push({ code: "KEY_MISSING" });
  if (d.signature === "invalid") r.push({ code: "SIGNATURE_INVALID", kid: d.kid });
  const key = i.ed25519PublicKey;
  if (key) {
    const want = policy.trustedKeys[i.agentId];
    if (want && want !== key) r.push({ code: "KEY_NOT_TRUSTED", key, pinned: want });
    const state = keys?.get(i.agentId);
    const had = pinned.get(i.agentId);
    if (state?.revoked) r.push({ code: "KEY_REVOKED", key, epoch: state.epoch });
    else if (state?.retired.includes(key)) r.push({ code: "STALE_EPOCH", key, epoch: state.epoch, registry: state.key });
    else if (had && had !== key) r.push({ code: "KEY_CHANGED", key, registry: had });
    const other = all.find((o) => o !== d && o.intent.agentId === i.agentId && o.intent.ed25519PublicKey && o.intent.ed25519PublicKey !== key);
    if (other) r.push({ code: "KEY_CONFLICT", key, other: other.intent.ed25519PublicKey, otherSource: other.provenance.sourceUri });
  }
  if (d.provenance.method !== "file") {
    const served = hostname(d.provenance.sourceUri);
    const named = i.endpoint ? hostname(i.endpoint) : null;
    if (!served || !named || !servedBy(served, named)) r.push({ code: "ORIGIN_MISMATCH", servedBy: served, endpoint: named });
  }
  const c = i.constraints;
  const missing = [...(c.maxSpendUsd === null ? ["maxSpendUsd"] : []), ...(c.maxLatencyMs === null ? ["maxLatencyMs"] : [])];
  if (missing.length) r.push({ code: "CONSTRAINT_UNSTATED", missing });
  if (c.maxSpendUsd !== null && c.maxSpendUsd > policy.maxPriceUsd) r.push({ code: "PRICE_OVER_CAP", have: c.maxSpendUsd, limit: policy.maxPriceUsd });
  if (c.maxLatencyMs !== null && c.maxLatencyMs > policy.maxLatencyMs) r.push({ code: "LATENCY_OVER_SLA", have: c.maxLatencyMs, limit: policy.maxLatencyMs });
  const extra = strs([...c.allowedScopes, ...i.tools.flatMap((t) => t.scopes)]).filter((s) => !policy.allowedScopes.includes(s));
  if (extra.length) r.push({ code: "SCOPE_NOT_ALLOWED", scopes: extra });
  const lacking = policy.requiredCapabilities.filter((x) => !i.capabilities.includes(x));
  if (lacking.length) r.push({ code: "CAPABILITY_MISSING", capabilities: lacking });
  return r;
}

const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * QUALIFIED candidates rank by lowest price, then lowest latency, then agentId and intentHash, so ties never depend
 * on the order sources were given. REJECTED ones follow, ordered by source. The first QUALIFIED one is selected.
 * `keys` is the registry's key history (registry.ts identities): with it, a retired key is STALE_EPOCH and a revoked
 * agent KEY_REVOKED; without it, any other key than the pinned one is KEY_CHANGED.
 */
export function qualifyIntents(policy: BuyerPolicy, found: Discovered[], unreadable: Unreadable[], pinned: Map<string, string>, registryHead: string | null, canonicalize: (v: unknown) => string, keys?: Map<string, KeyState>): QualificationMemo {
  const all = found.map((d): Candidate => {
    const reasons = reasonsFor(d, found, policy, pinned, keys);
    const i = d.intent;
    return { status: reasons.length ? "REJECTED" : "QUALIFIED", rank: null, agentId: i.agentId, name: i.name, sourceUri: i.sourceUri, sourceKind: i.sourceKind, intentHash: i.intentHash, signature: d.signature, maxSpendUsd: i.constraints.maxSpendUsd, maxLatencyMs: i.constraints.maxLatencyMs, reasons };
  });
  const ok = all.filter((c) => c.status === "QUALIFIED").sort((a, b) => (a.maxSpendUsd as number) - (b.maxSpendUsd as number) || (a.maxLatencyMs as number) - (b.maxLatencyMs as number) || byText(a.agentId, b.agentId) || byText(a.intentHash, b.intentHash));
  ok.forEach((c, n) => (c.rank = n + 1));
  const rejected = all.filter((c) => c.status === "REJECTED").sort((a, b) => byText(a.sourceUri, b.sourceUri) || byText(a.intentHash, b.intentHash));
  const body: Omit<QualificationMemo, "memoHash"> = {
    schema: MEMO_SCHEMA,
    inspection: "zero-thought-deterministic",
    policySha256: sha256(canonicalize(policy)),
    registryHead,
    candidates: [...ok, ...rejected],
    unreadable: [...unreadable].sort((a, b) => byText(a.sourceUri, b.sourceUri)),
    selected: ok[0] ? { agentId: ok[0].agentId, intentHash: ok[0].intentHash } : null,
  };
  return { ...body, memoHash: sha256(canonicalize(body)) };
}
