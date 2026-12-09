import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { basename, isAbsolute, relative, resolve } from "node:path";
import type { Sdk } from "./exchange.ts";
import { cardsInText, DescriptorError, fromCard, fromManifest, intentParams, isManifest, sealIntent, type BloomAgentIntent, type IntentBody } from "./intent.ts";

/**
 * Reads the sources a person names, and only those: nothing is crawled and no link is followed. A source is a file,
 * an https URL, or an https origin, which is resolved at A2A's well-known card paths (agent-card.json since A2A 0.3,
 * then agent.json). Plain http is fetched only on this machine's loopback, for testing. Redirects are refused, so a
 * card is always the one its URL served.
 *
 * Every card's signature is checked by Bloom Exchange's own verifyAgentCard: a detached EdDSA JWS over the card's
 * canonical JSON, under the Ed25519 key the card publishes (its settlement extension's jwks, named by kid).
 */
export const WELL_KNOWN = ["/.well-known/agent-card.json", "/.well-known/agent.json"];
const MAX_BYTES = 1_000_000;
const TIMEOUT_MS = 5_000;
const PUBKEY = /^[A-Za-z0-9_-]{43}$/;

/** valid: the card verifies under the key it names. invalid: it does not. absent: no signature. no-key: no key to check one. */
export type Signature = "valid" | "invalid" | "absent" | "no-key";
export type Provenance = { method: "well-known" | "url" | "file"; sourceUri: string; contentSha256: string };
export type Discovered = { intent: BloomAgentIntent; signature: Signature; kid: string | null; provenance: Provenance; noIndex: boolean };
export type Unreadable = { sourceUri: string; problem: string };
export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;
type Read = { bytes: Buffer; sourceUri: string; method: Provenance["method"] } | { sourceUri: string; problem: string };

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isLoopback = (h: string) => h === "localhost" || h === "[::1]" || /^127\./.test(h);
const posix = (p: string) => p.split("\\").join("/");

/** A file's sourceUri is relative to where the command ran, so the same files hash the same on every machine. */
export function fileUri(cwd: string, input: string): string {
  const abs = resolve(cwd, input);
  const rel = relative(cwd, abs);
  return `file:${rel && !rel.startsWith("..") && !isAbsolute(rel) ? posix(rel) : basename(abs)}`;
}

async function readSource(input: string, cwd: string, fetchFn: FetchLike): Promise<Read> {
  if (!/^https?:\/\//i.test(input)) {
    const sourceUri = fileUri(cwd, input);
    try {
      const st = statSync(resolve(cwd, input));
      if (!st.isFile()) return { sourceUri, problem: "not a file" };
      if (st.size > MAX_BYTES) return { sourceUri, problem: `larger than ${MAX_BYTES} bytes` };
      return { bytes: readFileSync(resolve(cwd, input)), sourceUri, method: "file" };
    } catch {
      return { sourceUri, problem: "cannot be read" };
    }
  }
  let u: URL;
  try {
    u = new URL(input);
  } catch {
    return { sourceUri: input, problem: "not a URL" };
  }
  if (u.protocol !== "https:" && !isLoopback(u.hostname)) return { sourceUri: u.href, problem: "only https is fetched (plain http only on this machine's loopback)" };
  const origin = (u.pathname === "/" || u.pathname === "") && !u.search;
  const urls = origin ? WELL_KNOWN.map((p) => new URL(p, u.origin).href) : [u.href];
  let problem = "";
  for (const url of urls) {
    let res: Response;
    try {
      res = await fetchFn(url, { redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS), headers: { accept: "application/json" } });
    } catch {
      problem = `${url} could not be fetched (network error, redirect or ${TIMEOUT_MS / 1000} s timeout)`;
      continue;
    }
    if (res.status === 404 && origin) {
      problem = `no card at ${WELL_KNOWN.join(" or ")}`;
      continue;
    }
    if (!res.ok) return { sourceUri: url, problem: `HTTP ${res.status}` };
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.length > MAX_BYTES) return { sourceUri: url, problem: `larger than ${MAX_BYTES} bytes` };
    return { bytes, sourceUri: url, method: origin ? "well-known" : "url" };
  }
  return { sourceUri: u.href, problem };
}

/** The card's signature, by Exchange's verifier, and the key it verified under. */
async function checkCard(card: Record<string, unknown>, sdk: Sdk): Promise<{ signature: Signature; kid: string | null; key: string | null }> {
  if (!Array.isArray(card.signatures) || card.signatures.length === 0) return { signature: "absent", kid: null, key: null };
  const keys = sdk.cardKeys(card);
  if (!keys.length) return { signature: "no-key", kid: null, key: null };
  let v: { valid: boolean; kid: string | null };
  try {
    v = await sdk.verifyAgentCard(card);
  } catch {
    v = { valid: false, kid: null };
  }
  const key = keys.find((k) => k.kid === v.kid)?.x;
  return v.valid && typeof key === "string" && PUBKEY.test(key) ? { signature: "valid", kid: v.kid, key } : { signature: "invalid", kid: v.kid, key: null };
}

export async function discover(inputs: string[], io: { cwd: string; fetch: FetchLike; sdk: Sdk }): Promise<{ found: Discovered[]; unreadable: Unreadable[] }> {
  const found: Discovered[] = [];
  const unreadable: Unreadable[] = [];
  for (const input of inputs) {
    const r = await readSource(input, io.cwd, io.fetch);
    if ("problem" in r) {
      unreadable.push({ sourceUri: r.sourceUri, problem: r.problem });
      continue;
    }
    const provenance: Provenance = { method: r.method, sourceUri: r.sourceUri, contentSha256: createHash("sha256").update(r.bytes).digest("hex") };
    const text = r.bytes.toString("utf8").replace(/^\uFEFF/, "");
    let doc: unknown;
    try {
      doc = JSON.parse(text);
    } catch {
      doc = undefined;
    }
    try {
      if (isObj(doc) && isManifest(doc)) {
        const body = fromManifest(doc, r.sourceUri, io.sdk.canonicalize);
        const meta = isObj(doc._meta) && isObj(doc._meta["ai.bloom/intent"]) ? doc._meta["ai.bloom/intent"] : {};
        found.push(seal(body, "absent", null, provenance, meta.noIndex === true, io.sdk));
      } else if (isObj(doc) && typeof doc.name === "string") found.push(await fromSignedCard(doc, r.sourceUri, "a2a-card", provenance, io.sdk));
      else if (doc !== undefined) unreadable.push({ sourceUri: r.sourceUri, problem: "neither an A2A agent card nor an MCP tools/list manifest" });
      else {
        const cards = cardsInText(text);
        if (!cards.length) unreadable.push({ sourceUri: r.sourceUri, problem: "not JSON, and no BEGIN AGENT CARD block in it" });
        for (const [i, card] of cards.entries()) {
          const sourceUri = cards.length > 1 ? `${r.sourceUri}#card-${i + 1}` : r.sourceUri;
          if (isObj(card) && typeof card.name === "string") found.push(await fromSignedCard(card, sourceUri, "metadata-block", { ...provenance, sourceUri }, io.sdk));
          else unreadable.push({ sourceUri, problem: "the AGENT CARD block is not a card (JSON, or base64url of it)" });
        }
      }
    } catch (e) {
      if (!(e instanceof DescriptorError)) throw e;
      unreadable.push({ sourceUri: r.sourceUri, problem: `a malformed descriptor: ${e.message}` });
    }
  }
  return { found, unreadable };
}

async function fromSignedCard(card: Record<string, unknown>, sourceUri: string, kind: "a2a-card" | "metadata-block", provenance: Provenance, sdk: Sdk): Promise<Discovered> {
  const c = await checkCard(card, sdk);
  return seal(fromCard(card, sourceUri, kind, c.key, sdk.canonicalize), c.signature, c.kid, provenance, intentParams(card).noIndex === true, sdk);
}

const seal = (body: IntentBody, signature: Signature, kid: string | null, provenance: Provenance, noIndex: boolean, sdk: Sdk): Discovered => ({ intent: sealIntent(body, sdk.canonicalize), signature, kid, provenance, noIndex });
