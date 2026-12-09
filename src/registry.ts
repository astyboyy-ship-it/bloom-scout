import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Discovered, Provenance } from "./discover.ts";
import type { BloomAgentIntent } from "./intent.ts";
import { IDENTITY_CODES, type QualificationMemo } from "./qualify-intent.ts";

/**
 * The passive registry (.bloom/agent-registry.jsonl by default): one hash-chained line for each agent intent that a
 * discovery resolved and whose card signature verified. It grows only from discoveries someone ran:
 * - **Nothing is crawled.** Only the sources a person named are read, and no link in them is followed.
 * - **Only the public intent is kept,** plus where it came from (method, URI, SHA-256 of the bytes served) and when.
 * - **Consent is honored:** a card whose intent extension says `"noIndex": true` is never written.
 * - **An identity failure is never written** (unsigned, bad signature, changed or conflicting key), so a spoofed card
 *   cannot replace the key an agent was first seen with. A real key rotation needs that agent's lines removed by hand.
 * - **Append-only:** a new or changed intent appends a line; an unchanged one appends nothing. Each line hashes the one
 *   before it, so an edited or deleted line is detected (not prevented): a broken chain stops every later run.
 * - **One writer at a time.** Two runs appending at once write two lines with the same seq; the next run then refuses
 *   the registry (exit 2), so the failure is loud, never a silent fork.
 */
export const REGISTRY_SCHEMA = "bloom-agent-registry/1";
export const GENESIS = "0".repeat(64);
export const DEFAULT_REGISTRY = ".bloom/agent-registry.jsonl";

export type Entry = {
  schema: typeof REGISTRY_SCHEMA;
  seq: number;
  prev: string;
  discoveredAt: string;
  provenance: Provenance & { signature: "valid"; kid: string | null };
  agentId: string;
  intentHash: string;
  intent: BloomAgentIntent;
  hash: string;
};
type Canon = (v: unknown) => string;

export class RegistryError extends Error {}

const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const entryHash = (e: Omit<Entry, "hash">, canonicalize: Canon) => sha256(canonicalize(e));

/** Every line, checked: schema, sequence, the link to the line before, and each line's own hash. */
export function readRegistry(file: string, canonicalize: Canon): { entries: Entry[]; head: string | null } {
  if (!existsSync(file)) return { entries: [], head: null };
  const lines = readFileSync(file, "utf8").split("\n").filter((l) => l.trim() !== "");
  const entries: Entry[] = [];
  let prev = GENESIS;
  for (const [n, line] of lines.entries()) {
    let e: Entry;
    try {
      e = JSON.parse(line) as Entry;
    } catch {
      throw new RegistryError(`line ${n + 1} is not JSON`);
    }
    const { hash, ...body } = e;
    if (e?.schema !== REGISTRY_SCHEMA || e.seq !== n || e.prev !== prev || entryHash(body, canonicalize) !== hash)
      throw new RegistryError(`the chain breaks at line ${n + 1}: it was edited, reordered or a line before it was removed`);
    entries.push(e);
    prev = hash;
  }
  return { entries, head: entries.length ? prev : null };
}

/** The last key recorded for each agent: what a later discovery's key is compared with. */
export function pinnedKeys(entries: Entry[]): Map<string, string> {
  const m = new Map<string, string>();
  for (const e of entries) if (e.intent.ed25519PublicKey) m.set(e.agentId, e.intent.ed25519PublicKey);
  return m;
}

export type IndexResult = { added: Entry[]; known: number; notIndexed: { agentId: string; sourceUri: string; why: string }[] };

/** Writes what the memo shows to be a verified identity; the memo itself was decided against the registry as it was. */
export function indexDiscovered(file: string, found: Discovered[], memo: QualificationMemo, now: string, canonicalize: Canon): IndexResult {
  const { entries, head } = readRegistry(file, canonicalize);
  const latest = new Map(entries.map((e) => [e.agentId, e.intentHash]));
  const res: IndexResult = { added: [], known: 0, notIndexed: [] };
  let prev = head ?? GENESIS;
  let seq = entries.length;
  const lines: string[] = [];
  for (const d of found) {
    const c = memo.candidates.find((x) => x.intentHash === d.intent.intentHash && x.sourceUri === d.intent.sourceUri);
    const idCode = c?.reasons.find((r) => IDENTITY_CODES.includes(r.code));
    const skip = (why: string) => res.notIndexed.push({ agentId: d.intent.agentId, sourceUri: d.intent.sourceUri, why });
    if (d.signature !== "valid" || idCode) skip(idCode ? idCode.code : `signature ${d.signature}`);
    else if (d.noIndex) skip("the card asks not to be indexed (noIndex)");
    else if (latest.get(d.intent.agentId) === d.intent.intentHash) res.known++;
    else {
      const body: Omit<Entry, "hash"> = { schema: REGISTRY_SCHEMA, seq, prev, discoveredAt: now, provenance: { ...d.provenance, signature: "valid", kid: d.kid }, agentId: d.intent.agentId, intentHash: d.intent.intentHash, intent: d.intent };
      const e: Entry = { ...body, hash: entryHash(body, canonicalize) };
      lines.push(`${JSON.stringify(e)}\n`);
      res.added.push(e);
      latest.set(e.agentId, e.intentHash);
      prev = e.hash;
      seq++;
    }
  }
  if (lines.length) {
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, lines.join(""));
  }
  return res;
}
