import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Discovered, Provenance } from "./discover.ts";
import type { BloomAgentIntent } from "./intent.ts";
import { IDENTITY_CODES, type QualificationMemo } from "./qualify-intent.ts";

/**
 * The passive registry (.bloom/agent-registry.jsonl by default): a hash-chained line for each agent intent a discovery
 * resolved and whose card signature verified, and for each key rotation or revocation an operator made.
 * - **Nothing is crawled.** Only the sources a person named are read, and no link in them is followed.
 * - **Only the public intent is kept,** plus where it came from (method, URI, SHA-256 of the bytes served) and when.
 * - **Consent is honored:** a card whose intent extension says `"noIndex": true` is never written.
 * - **An identity failure is never written** (unsigned, bad signature, changed, conflicting, retired or revoked key), so a
 *   spoofed card cannot replace the key an agent was first seen with.
 * - **Keys change only by an explicit entry.** `scout-match registry rotate` pins a new key and `registry revoke` pins
 *   none; each raises the agent's key epoch. A key retired this way never comes back: a card signed with it is
 *   STALE_EPOCH, and any card for a revoked agent is KEY_REVOKED until a rotation pins a new key.
 * - **Append-only:** a new or changed intent appends a line, an unchanged one nothing. Each line hashes the one before
 *   it, so an edited or deleted line is detected (not prevented), and a broken chain stops every later run.
 * - **One writer at a time, all or nothing:** a lock directory serializes writers, and each write replaces the file
 *   through a temporary file and a rename.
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
/** An operator's key action. `key` is the key pinned from now on (null: revoked); `retired` the one it replaces. */
export type KeyEntry = { schema: typeof REGISTRY_SCHEMA; seq: number; prev: string; kind: "rotation" | "revocation"; agentId: string; key: string | null; retired: string | null; epoch: number; reason: string; at: string; hash: string };
export type AnyEntry = Entry | KeyEntry;
export type Identity = { key: string | null; epoch: number; revoked: boolean; retired: string[] };
type Canon = (v: unknown) => string;

export class RegistryError extends Error {}

const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const entryHash = (e: Omit<AnyEntry, "hash">, canonicalize: Canon) => sha256(canonicalize(e));
const isKey = (e: AnyEntry): e is KeyEntry => "kind" in e && (e.kind === "rotation" || e.kind === "revocation");
const PUBKEY = /^[A-Za-z0-9_-]{43}$/;

/** Applies one entry to the identities, or says why it cannot follow from them. */
function apply(ids: Map<string, Identity>, e: AnyEntry): string | null {
  const id = ids.get(e.agentId);
  if (!isKey(e)) {
    const key = e.intent?.ed25519PublicKey ?? null;
    if (!id) return ids.set(e.agentId, { key, epoch: 0, revoked: false, retired: [] }), null;
    return id.key === key ? null : "a discovery under a key the registry did not pin";
  }
  if (!id) return `a ${e.kind} for an agent the registry has never seen`;
  if (e.epoch !== id.epoch + 1 || e.retired !== id.key) return `a ${e.kind} that does not follow from the identity before it`;
  if (e.kind === "revocation" && (id.revoked || e.key !== null)) return "a revocation of an agent already revoked, or one that pins a key";
  if (e.kind === "rotation" && (typeof e.key !== "string" || !PUBKEY.test(e.key) || e.key === id.key || id.retired.includes(e.key))) return "a rotation to a key that is not new";
  ids.set(e.agentId, { key: e.key, epoch: e.epoch, revoked: e.kind === "revocation", retired: id.key ? [...id.retired, id.key] : id.retired });
  return null;
}

/** Every line, checked: schema, sequence, the link to the line before, its own hash, and that it follows from the identities. */
export function readRegistry(file: string, canonicalize: Canon): { entries: AnyEntry[]; head: string | null; identities: Map<string, Identity>; text: string } {
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  const lines = text.split("\n").filter((l) => l.trim() !== "");
  const entries: AnyEntry[] = [];
  const ids = new Map<string, Identity>();
  let prev = GENESIS;
  for (const [n, line] of lines.entries()) {
    let e: AnyEntry;
    try {
      e = JSON.parse(line) as AnyEntry;
    } catch {
      throw new RegistryError(`line ${n + 1} is not JSON`);
    }
    const { hash, ...body } = e;
    if (e?.schema !== REGISTRY_SCHEMA || e.seq !== n || e.prev !== prev || entryHash(body, canonicalize) !== hash)
      throw new RegistryError(`the chain breaks at line ${n + 1}: it was edited, reordered or a line before it was removed`);
    const bad = apply(ids, e);
    if (bad) throw new RegistryError(`line ${n + 1} is ${bad}`);
    entries.push(e);
    prev = hash;
  }
  return { entries, head: entries.length ? prev : null, identities: ids, text };
}

/** The key each agent is pinned to now (a revoked agent has none): what a later discovery's key is compared with. */
export function pinnedKeys(entries: AnyEntry[]): Map<string, string> {
  const ids = new Map<string, Identity>();
  for (const e of entries) apply(ids, e);
  return new Map([...ids].filter(([, i]) => i.key !== null).map(([a, i]) => [a, i.key as string]));
}
export function identities(entries: AnyEntry[]): Map<string, Identity> {
  const ids = new Map<string, Identity>();
  for (const e of entries) apply(ids, e);
  return ids;
}

const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Reads, decides and writes under one lock, so no two writers ever start from the same version. */
function locked<T>(file: string, fn: () => T): T {
  const lock = `${file}.lock`;
  mkdirSync(dirname(file), { recursive: true });
  const until = Date.now() + 10_000;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      try {
        if (Date.now() - statSync(lock).mtimeMs > 30_000) {
          rmSync(lock, { recursive: true, force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() > until) throw new RegistryError(`the registry is locked by another writer (${basename(lock)}) for too long`);
      pause(20);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

/** Windows refuses a rename over a file another process holds for a moment (a reader, a scanner): retry those only. */
function renameRetrying(from: string, to: string): void {
  for (let i = 0; ; i++) {
    try {
      return renameSync(from, to);
    } catch (e) {
      if (i >= 40 || !["EPERM", "EBUSY", "EACCES"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
      pause(Math.min(10 + i * 5, 100));
    }
  }
}

function replace(file: string, text: string, lines: string[]): void {
  if (!lines.length) return;
  const tmp = join(dirname(file), `.${basename(file)}.${process.pid}.${Date.now()}.tmp`);
  try {
    writeFileSync(tmp, `${text}${text === "" || text.endsWith("\n") ? "" : "\n"}${lines.join("")}`);
    renameRetrying(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export type IndexResult = { added: Entry[]; known: number; notIndexed: { agentId: string; sourceUri: string; why: string }[] };

/** Writes what the memo shows to be a verified identity; the memo itself was decided against the registry as it was. */
export function indexDiscovered(file: string, found: Discovered[], memo: QualificationMemo, now: string, canonicalize: Canon): IndexResult {
  return locked(file, () => {
    const { entries, head, text } = readRegistry(file, canonicalize);
    const latest = new Map(entries.filter((e): e is Entry => !isKey(e)).map((e) => [e.agentId, e.intentHash]));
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
    replace(file, text, lines);
    return res;
  });
}

export type KeyResult = { outcome: "RECORDED" | "DUPLICATE_IGNORED"; entry: KeyEntry | null; identity: Identity };

/**
 * An operator's key action, appended as one entry. Rotating to the key already pinned, or revoking an agent already
 * revoked, appends nothing (DUPLICATE_IGNORED). A key the agent was ever retired from is refused: it never comes back.
 */
export function keyAction(file: string, kind: KeyEntry["kind"], agentId: string, key: string | null, reason: string, now: string, canonicalize: Canon): KeyResult {
  return locked(file, () => {
    const { entries, head, identities: ids, text } = readRegistry(file, canonicalize);
    const id = ids.get(agentId);
    if (!id) throw new RegistryError(`no agent ${agentId} in the registry: discover it first`);
    if (!reason.trim()) throw new RegistryError(`a ${kind} needs a --reason`);
    if (kind === "rotation") {
      if (typeof key !== "string" || !PUBKEY.test(key)) throw new RegistryError("--key takes an Ed25519 public key (43 base64url characters)");
      if (key === id.key) return { outcome: "DUPLICATE_IGNORED", entry: null, identity: id };
      if (id.retired.includes(key)) throw new RegistryError(`${key.slice(0, 12)}… was retired from ${agentId} before: a retired key never comes back (STALE_EPOCH)`);
    } else if (id.revoked) return { outcome: "DUPLICATE_IGNORED", entry: null, identity: id };
    const body: Omit<KeyEntry, "hash"> = { schema: REGISTRY_SCHEMA, seq: entries.length, prev: head ?? GENESIS, kind, agentId, key: kind === "rotation" ? key : null, retired: id.key, epoch: id.epoch + 1, reason: reason.trim(), at: now };
    const entry: KeyEntry = { ...body, hash: entryHash(body, canonicalize) };
    const next = new Map(ids);
    const bad = apply(next, entry);
    if (bad) throw new RegistryError(`the ${kind} would be ${bad}`);
    replace(file, text, [`${JSON.stringify(entry)}\n`]);
    return { outcome: "RECORDED", entry, identity: next.get(agentId) as Identity };
  });
}
