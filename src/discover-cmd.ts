import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { discover } from "./discover.ts";
import { loadSdk, preflightSdk } from "./exchange.ts";
import { parseBuyerPolicy, qualifyIntents, type Candidate, type QualificationMemo, type Reason } from "./qualify-intent.ts";
import { DEFAULT_REGISTRY, identities, indexDiscovered, pinnedKeys, readRegistry, type IndexResult } from "./registry.ts";

/**
 * scout-match discover: resolve the named sources, check every card's signature, qualify each agent against the
 * buyer policy, write the memo and the selected intent, and index every verified identity in the registry.
 */
export const DISCOVER_MARKER = ".scout-match-discovery";
export type DiscoverArgs = { sources: string[]; policy: string; registry: string | null; out: string; now: string | null; json: boolean; exchange: string };
export class InputError extends Error {}

const short = (s: unknown) => `${String(s).slice(0, 12)}…`;
const usd = (n: unknown) => (typeof n === "number" ? `$${Number.isInteger(n * 100) ? n.toFixed(2) : String(n)}` : "-");
const list = (v: unknown) => (Array.isArray(v) ? v.join(",") : "");

/** One reason in a line a person can check against the card and the policy. */
export function says(r: Reason): string {
  switch (r.code) {
    case "PRICE_OVER_CAP":
      return `PRICE_OVER_CAP ${usd(r.have)} > ${usd(r.limit)}`;
    case "LATENCY_OVER_SLA":
      return `LATENCY_OVER_SLA ${String(r.have)} > ${String(r.limit)} ms`;
    case "SCOPE_NOT_ALLOWED":
      return `SCOPE_NOT_ALLOWED ${list(r.scopes)}`;
    case "CAPABILITY_MISSING":
      return `CAPABILITY_MISSING ${list(r.capabilities)}`;
    case "CONSTRAINT_UNSTATED":
      return `CONSTRAINT_UNSTATED ${list(r.missing)}`;
    case "KEY_CHANGED":
      return `KEY_CHANGED: registry pinned ${short(r.registry)}, card has ${short(r.key)}`;
    case "STALE_EPOCH":
      return `STALE_EPOCH: ${short(r.key)} was retired; the registry is at key epoch ${String(r.epoch)}`;
    case "KEY_REVOKED":
      return `KEY_REVOKED at key epoch ${String(r.epoch)}`;
    case "KEY_NOT_TRUSTED":
      return `KEY_NOT_TRUSTED: policy pins ${short(r.pinned)}`;
    case "KEY_CONFLICT":
      return `KEY_CONFLICT with ${String(r.otherSource)}`;
    case "ORIGIN_MISMATCH":
      return `ORIGIN_MISMATCH: served by ${String(r.servedBy)}`;
    default:
      return r.code;
  }
}

function line(c: Candidate, width: number): string {
  const id = c.agentId.padEnd(width);
  if (c.status === "QUALIFIED") return `  QUALIFIED #${c.rank}  ${id}  ${usd(c.maxSpendUsd)}/task  ${c.maxLatencyMs} ms  intent ${short(c.intentHash)}  ${c.sourceKind}, signed`;
  return `  REJECTED      ${id}  ${c.reasons.map(says).join("; ")}`;
}

export function renderDiscovery(memo: QualificationMemo, idx: IndexResult | null, registryShown: string | null, outShown: string, written: string[], sources: number): string {
  const width = Math.max(0, ...memo.candidates.map((c) => c.agentId.length));
  const L = [`Bloom Scout Match · discover · ${memo.inspection}: ${memo.candidates.length} agent(s) from ${sources} source(s), no model call`];
  for (const c of memo.candidates) L.push(line(c, width));
  for (const u of memo.unreadable) L.push(`  UNREADABLE    ${u.sourceUri}: ${u.problem}`);
  const sel = memo.selected && memo.candidates.find((c) => c.intentHash === memo.selected?.intentHash);
  L.push(sel ? `Selected:  ${sel.agentId}, intent ${sel.intentHash}` : "NO MATCH: no agent met the buyer policy, so nothing was selected.");
  if (idx && registryShown) L.push(`Registry:  ${registryShown}: ${idx.added.length} added, ${idx.known} already known, ${idx.notIndexed.length} not indexed${idx.added.length ? `; head ${short(idx.added.at(-1)?.hash)}` : ""}`);
  L.push(`Memo:      ${memo.memoHash}`, `Wrote ${outShown}: ${written.join(", ")}.`);
  return `${L.join("\n")}\n`;
}

export async function discoverMain(a: DiscoverArgs, io: { stdout: (s: string) => void; cwd: string }): Promise<number> {
  if (!a.sources.length) throw new InputError("discover needs at least one source: a card or manifest file, an https URL, or an https origin");
  if (a.now !== null && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(a.now)) throw new InputError("--now must be an ISO time in UTC, such as 2026-01-15T12:00:00Z");
  preflightSdk(a.exchange);
  const sdk = await loadSdk(a.exchange);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(resolve(io.cwd, a.policy), "utf8").replace(/^\uFEFF/, ""));
  } catch {
    throw new InputError(`the buyer policy is not a readable JSON file: ${a.policy}`);
  }
  const policy = parseBuyerPolicy(raw);
  const out = resolve(io.cwd, a.out);
  if (existsSync(out) && readdirSync(out).length && !readdirSync(out).includes(DISCOVER_MARKER)) throw new InputError(`--out ${out} already holds other files: choose a new or empty folder`);
  const regFile = a.registry === null ? null : resolve(io.cwd, a.registry);
  const reg = regFile ? readRegistry(regFile, sdk.canonicalize) : { entries: [], head: null };

  const { found, unreadable } = await discover(a.sources, { cwd: io.cwd, fetch: globalThis.fetch, sdk });
  const memo = qualifyIntents(policy, found, unreadable, pinnedKeys(reg.entries), reg.head, sdk.canonicalize, identities(reg.entries));
  const idx = regFile ? indexDiscovered(regFile, found, memo, a.now ?? new Date().toISOString(), sdk.canonicalize) : null;

  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, DISCOVER_MARKER), "Written by scout-match discover; replaced on every run.\n");
  writeFileSync(join(out, "qualification-memo.json"), `${JSON.stringify(memo, null, 2)}\n`);
  const written = ["qualification-memo.json"];
  rmSync(join(out, "qualified-intent.json"), { force: true });
  const chosen = memo.selected && found.find((d) => d.intent.intentHash === memo.selected?.intentHash);
  if (chosen) {
    writeFileSync(join(out, "qualified-intent.json"), `${JSON.stringify(chosen.intent, null, 2)}\n`);
    written.push("qualified-intent.json");
  }
  const show = (p: string) => relative(io.cwd, p).split("\\").join("/") || ".";
  io.stdout(a.json ? `${JSON.stringify(memo, null, 2)}\n` : renderDiscovery(memo, idx, regFile && show(regFile), `${show(out)}/`, written, a.sources.length));
  return memo.selected ? 0 : 1;
}

export { DEFAULT_REGISTRY };
