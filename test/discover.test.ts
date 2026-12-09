import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { agentCard, buildFixtures, BUYER_POLICY, MARKET, seedOf, signCard, TOOLS, unsignedCard } from "../scripts/discovery-fixtures.ts";
import { discover, type Discovered } from "../src/discover.ts";
import { loadSdk, type Sdk } from "../src/exchange.ts";
import { cardsInText, intentHashOf, intentIntact, type IntentBody } from "../src/intent.ts";
import { parseBuyerPolicy, PolicyError, qualifyIntents, servedBy, type QualificationMemo } from "../src/qualify-intent.ts";
import { indexDiscovered, pinnedKeys, readRegistry, RegistryError, type Entry } from "../src/registry.ts";

/**
 * Discovery, qualification and the passive registry. Everything here needs only Bloom Exchange's SDK source (no npm
 * ci): BLOOM_EXCHANGE_DIR, or ../bloom-exchange. Without it these tests skip and say so.
 */
const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..");
const BIN = join(REPO, "bin", "scout-match.mjs");
const EX = resolve(process.env.BLOOM_EXCHANGE_DIR ?? join(REPO, "..", "bloom-exchange"));
const skip = existsSync(join(EX, "packages", "sdk", "src", "verify.ts")) ? false : `no bloom-exchange checkout at ${EX} (set BLOOM_EXCHANGE_DIR)`;
const sdk: Sdk | null = skip ? null : await loadSdk(EX);
const S = () => sdk as Sdk;
const policy = parseBuyerPolicy(BUYER_POLICY);
const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));
const env: NodeJS.ProcessEnv = { ...process.env, BLOOM_EXCHANGE_DIR: EX };
delete env.NODE_TEST_CONTEXT;
const cli = (args: string[], cwd: string) => spawnSync(process.execPath, [BIN, ...args], { cwd, env, encoding: "utf8", timeout: 60_000 });
const noFetch = async (): Promise<Response> => {
  throw new Error("no network in this test");
};
const FIX = readdirSync(join(REPO, "fixtures", "discovery"))
  .sort()
  .map((f) => `fixtures/discovery/${f}`);
const run = async (sources: string[], cwd = REPO) => discover(sources, { cwd, fetch: noFetch, sdk: S() });
const memoOf = (d: { found: Discovered[]; unreadable: [] | { sourceUri: string; problem: string }[] }, pinned = new Map<string, string>(), head: string | null = null) => qualifyIntents(policy, d.found, d.unreadable, pinned, head, S().canonicalize);
const codes = (m: QualificationMemo) => Object.fromEntries(m.candidates.map((c) => [c.agentId, c.status === "QUALIFIED" ? `#${c.rank}` : c.reasons.map((r) => r.code).join(",")]));
const write = (dir: string, name: string, v: unknown) => (writeFileSync(join(dir, name), typeof v === "string" ? v : JSON.stringify(v)), join(dir, name));

test("intent hash test vector: Exchange's canonical JSON of this record hashes to e2cd0d08…265a (bloom-boundary and Bloom Gate assert the same)", { skip }, () => {
  const body = { schema: "bloom-agent-intent/1", agentId: "vector.sellers.example", name: 'vector ☃ "q"', sourceUri: "file:vector.agent-card.json", sourceKind: "a2a-card", endpoint: "https://vector.sellers.example/a2a", capabilities: ["run_inference"], tools: [{ name: "run_inference", digest: "ab".repeat(32), scopes: ["inference:run"] }], constraints: { maxSpendUsd: 0.06, maxLatencyMs: 800, allowedScopes: ["inference:run", "quote:read"] }, ed25519PublicKey: "FIA2XyB-Ftc2hEAu57kkCE1IAIJYVVto28CcTYhENqk" } as IntentBody;
  assert.equal(intentHashOf(body, S().canonicalize), "e2cd0d08e82588211977d6dd3cbc0547cdd6616dd8c08cc977dccec1c612265a");
});

test("the fixtures are what scripts/discovery-fixtures.ts builds, byte for byte (deterministic Ed25519)", { skip }, async () => {
  for (const [name, body] of Object.entries(await buildFixtures(S()))) assert.equal(readFileSync(join(REPO, "fixtures", name), "utf8").replace(/\r\n/g, "\n"), body, name);
});

test("ingests signed A2A cards, a plain A2A card, an MCP tools/list manifest and a card in an email; three qualify, five are rejected with codes", { skip }, async () => {
  const d = await run(FIX);
  assert.deepEqual(d.unreadable, []);
  const m = memoOf(d);
  assert.deepEqual(codes(m), {
    "qwen-midprice.sellers.example": "#1",
    "phi-mini.sellers.example": "#2",
    "llama-fast.sellers.example": "#3",
    "llama-cheap-slow.sellers.example": "LATENCY_OVER_SLA",
    "llama-premium.sellers.example": "PRICE_OVER_CAP",
    "mistral-wide.sellers.example": "SCOPE_NOT_ALLOWED",
    "open-agent.sellers.example": "CARD_UNSIGNED,CONSTRAINT_UNSTATED",
    "tools.sellers.example": "KEY_MISSING",
  });
  assert.deepEqual(m.selected?.agentId, "qwen-midprice.sellers.example");
  const by = (id: string) => d.found.find((x) => x.intent.agentId === id) as Discovered;
  assert.deepEqual([by("phi-mini.sellers.example").intent.sourceKind, by("tools.sellers.example").intent.sourceKind, by("open-agent.sellers.example").signature], ["metadata-block", "mcp-manifest", "absent"]);
  const q = by("qwen-midprice.sellers.example").intent;
  assert.deepEqual(q.tools.map((t) => [t.name, t.scopes]), [["job_status", ["quote:read"]], ["quote", ["quote:read"]], ["run_inference", ["inference:run"]]]);
  assert.match(q.ed25519PublicKey ?? "", /^[A-Za-z0-9_-]{43}$/);
  assert.ok(intentIntact(q, S().canonicalize));
  const premium = m.candidates.find((c) => c.agentId === "llama-premium.sellers.example");
  assert.deepEqual(premium?.reasons, [{ code: "PRICE_OVER_CAP", have: 0.4, limit: 0.1 }], "a reason is the facts it compared, not prose");
});

test("deterministic: the same sources give the same memo hash in any order; a changed policy limit changes it", { skip }, async () => {
  const a = memoOf(await run(FIX));
  const b = memoOf(await run([...FIX].reverse()));
  assert.equal(a.memoHash, b.memoHash);
  const loose = qualifyIntents(parseBuyerPolicy({ ...BUYER_POLICY, maxLatencyMs: 3000 }), (await run(FIX)).found, [], new Map(), null, S().canonicalize);
  assert.notEqual(loose.memoHash, a.memoHash);
  assert.equal(loose.selected?.agentId, "llama-cheap-slow.sellers.example", "a looser SLA admits the cheapest card");
});

test("spoofed key: a swapped key fails SIGNATURE_INVALID; a copy re-signed by another key is KEY_CONFLICT beside the real card and KEY_CHANGED against the registry", { skip }, async () => {
  const dir = tmp("scout-spoof-");
  const qwen = MARKET[0] as (typeof MARKET)[0];
  const real = await agentCard(qwen, S());
  const attacker = await S().AgentKey.fromSeed(seedOf("attacker"));
  // 1. the attacker's key put in the real card, the real signature left as it was
  const swapped = structuredClone(real) as { capabilities: { extensions: { params: { jwks: { keys: { x: string }[] } } }[] } };
  ((swapped.capabilities.extensions[0] as { params: { jwks: { keys: { x: string }[] } } }).params.jwks.keys[0] as { x: string }).x = attacker.publicKey;
  // 2. the same card rebuilt around the attacker's key and signed by it: self-consistent, so its signature verifies
  const forged = await signCard(unsignedCard(qwen, attacker.publicKey), "attacker", S());
  const f = { real: write(dir, "real.json", real), swapped: write(dir, "swapped.json", swapped), forged: write(dir, "forged.json", forged) };

  const one = memoOf(await run([f.swapped], dir));
  assert.deepEqual(one.candidates[0]?.reasons.map((r) => r.code), ["SIGNATURE_INVALID"]);
  assert.equal(one.selected, null);

  const both = memoOf(await run([f.real, f.forged], dir));
  assert.deepEqual(both.candidates.map((c) => c.reasons.map((r) => r.code)), [["KEY_CONFLICT"], ["KEY_CONFLICT"]], "never pick between two keys for one agent");

  const reg = join(dir, "reg.jsonl");
  const first = await run([f.real], dir);
  indexDiscovered(reg, first.found, memoOf(first), "2026-12-09T12:00:00Z", S().canonicalize);
  const later = await run([f.forged], dir);
  const r = readRegistry(reg, S().canonicalize);
  const m = memoOf(later, pinnedKeys(r.entries), r.head);
  assert.deepEqual(m.candidates[0]?.reasons.map((x) => x.code), ["KEY_CHANGED"]);
  const idx = indexDiscovered(reg, later.found, m, "2026-12-09T12:01:00Z", S().canonicalize);
  assert.deepEqual([idx.added.length, idx.notIndexed[0]?.why], [0, "KEY_CHANGED"], "a spoofed card never replaces the pinned key");
  assert.equal(memoOf(later).candidates[0]?.status, "QUALIFIED", "with no history a self-signed file is only as good as its key: the limit trustedKeys closes");
  const pinnedPolicy = parseBuyerPolicy({ ...BUYER_POLICY, trustedKeys: { "qwen-midprice.sellers.example": pinnedKeys(r.entries).get("qwen-midprice.sellers.example") } });
  assert.deepEqual(qualifyIntents(pinnedPolicy, later.found, [], new Map(), null, S().canonicalize).candidates[0]?.reasons.map((x) => x.code), ["KEY_NOT_TRUSTED"]);
});

test("passive registry: verified identities are indexed once, a changed intent appends, noIndex is honored, and an edited line stops the run", { skip }, async () => {
  const dir = tmp("scout-registry-");
  const reg = join(dir, ".bloom", "agent-registry.jsonl");
  const d = await run(FIX);
  const first = indexDiscovered(reg, d.found, memoOf(d), "2026-12-09T12:00:00Z", S().canonicalize);
  assert.deepEqual([first.added.length, first.known, first.notIndexed.map((x) => x.why).sort()], [6, 0, ["CARD_UNSIGNED", "KEY_MISSING"]]);
  const again = indexDiscovered(reg, d.found, memoOf(d), "2026-12-09T12:05:00Z", S().canonicalize);
  assert.deepEqual([again.added.length, again.known], [0, 6], "an unchanged intent appends nothing");

  const v2 = await agentCard({ ...(MARKET[0] as (typeof MARKET)[0]), tools: ["quote", "run_inference", "job_status", "export_history"] }, S());
  const quiet = await agentCard({ label: "quiet", maxSpendUsd: 0.05, maxLatencyMs: 500, allowedScopes: ["inference:run"], tools: ["run_inference"], noIndex: true }, S());
  const d2 = await run([write(dir, "v2.json", v2), write(dir, "quiet.json", quiet)], dir);
  const res = indexDiscovered(reg, d2.found, memoOf(d2), "2026-12-09T12:10:00Z", S().canonicalize);
  assert.deepEqual([res.added.map((e) => e.agentId), res.notIndexed.map((x) => x.why)], [["qwen-midprice.sellers.example"], ["the card asks not to be indexed (noIndex)"]]);
  const all = readRegistry(reg, S().canonicalize);
  assert.deepEqual([all.entries.length, all.entries.at(-1)?.seq, all.entries.at(-1)?.prev], [7, 6, all.entries.at(-2)?.hash]);
  assert.deepEqual(Object.keys(all.entries[0] ?? {}).sort(), ["agentId", "discoveredAt", "hash", "intent", "intentHash", "prev", "provenance", "schema", "seq"]);
  assert.match((all.entries[0] as Entry | undefined)?.provenance.contentSha256 ?? "", /^[0-9a-f]{64}$/);

  const lines = readFileSync(reg, "utf8").split("\n");
  lines[2] = (lines[2] as string).replace('"maxSpendUsd":0.4', '"maxSpendUsd":0.04');
  writeFileSync(reg, lines.join("\n"));
  assert.throws(() => readRegistry(reg, S().canonicalize), (e: unknown) => e instanceof RegistryError && /chain breaks at line 3/.test(e.message));
  const r = cli(["discover", ...FIX.map((f) => join(REPO, f)), "--policy", join(REPO, "fixtures", "buyer-policy.json"), "--registry", reg, "--out", join(dir, "out")], dir);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /the registry was refused: the chain breaks at line 3/);
  assert.ok(!existsSync(join(dir, "out")), "nothing was written");
});

test("open formats: a base64url card in a post, JSON-RPC wrapped tools/list, and malformed sources are UNREADABLE without stopping the run", { skip }, async () => {
  const dir = tmp("scout-formats-");
  const card = await agentCard(MARKET[1] as (typeof MARKET)[1], S());
  const post = `Our agent for your directory:\n-----BEGIN AGENT CARD-----\n${Buffer.from(JSON.stringify(card)).toString("base64url").replace(/(.{64})/g, "$1\n")}\n-----END AGENT CARD-----\n`;
  assert.equal(cardsInText(post).length, 1);
  const rpc = { jsonrpc: "2.0", id: 1, result: { tools: [TOOLS.quote], _meta: { "ai.bloom/intent": { endpoint: "https://rpc.sellers.example/mcp", maxSpendUsd: 0.01, maxLatencyMs: 100, allowedScopes: ["quote:read"] } } } };
  const dup = { tools: [TOOLS.quote, TOOLS.quote] };
  const d = await run([write(dir, "post.txt", post), write(dir, "rpc.json", rpc), write(dir, "dup.json", dup), write(dir, "notes.txt", "no card here"), write(dir, "policy.json", BUYER_POLICY), join(dir, "missing.json")], dir);
  assert.deepEqual(d.found.map((x) => [x.intent.sourceKind, x.intent.agentId, x.signature]), [["metadata-block", "llama-fast.sellers.example", "valid"], ["mcp-manifest", "rpc.sellers.example", "absent"]]);
  assert.deepEqual(d.unreadable.map((u) => [u.sourceUri, u.problem]), [
    ["file:dup.json", "a malformed descriptor: it lists the tool quote twice"],
    ["file:notes.txt", "not JSON, and no BEGIN AGENT CARD block in it"],
    ["file:policy.json", "neither an A2A agent card nor an MCP tools/list manifest"],
    ["file:missing.json", "cannot be read"],
  ]);
  const noKey = structuredClone(card) as { capabilities: { extensions: unknown[] } };
  noKey.capabilities.extensions = noKey.capabilities.extensions.slice(1);
  assert.equal((await run([write(dir, "nokey.json", noKey)], dir)).found[0]?.signature, "no-key");
});

test("well-known resolution over HTTP: agent-card.json first, then agent.json; the served host must match the card; redirects and plain http off loopback are refused", { skip }, async () => {
  const routes = new Map<string, { status: number; body?: string; location?: string }>();
  const server: Server = createServer((req, res) => {
    const r = routes.get(req.url ?? "") ?? { status: 404 };
    res.writeHead(r.status, r.location ? { location: r.location } : { "content-type": "application/json" });
    res.end(r.body ?? "");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as { port: number }).port;
  const origin = `http://127.0.0.1:${port}`;
  try {
    const spec = MARKET[0] as (typeof MARKET)[0];
    const own = JSON.stringify(await agentCard(spec, S(), spec.label, `${origin}/a2a`));
    routes.set("/.well-known/agent.json", { status: 200, body: own });
    let d = await discover([origin], { cwd: REPO, fetch: globalThis.fetch, sdk: S() });
    assert.deepEqual([d.found[0]?.provenance.method, d.found[0]?.intent.sourceUri, d.found[0]?.signature], ["well-known", `${origin}/.well-known/agent.json`, "valid"]);
    assert.equal(memoOf(d).candidates[0]?.status, "QUALIFIED");

    routes.set("/.well-known/agent-card.json", { status: 200, body: JSON.stringify(await agentCard(spec, S())) });
    d = await discover([origin], { cwd: REPO, fetch: globalThis.fetch, sdk: S() });
    assert.equal(d.found[0]?.intent.sourceUri, `${origin}/.well-known/agent-card.json`, "A2A 0.3's path wins");
    assert.deepEqual(memoOf(d).candidates[0]?.reasons.map((r) => r.code), ["ORIGIN_MISMATCH"], "a card naming qwen-midprice.sellers.example, served by 127.0.0.1");
    assert.deepEqual([servedBy("example.com", "api.example.com"), servedBy("example.com", "example.com"), servedBy("tenant.example.com", "example.com"), servedBy("example.com", "badexample.com")], [true, true, false, false], "a subdomain never speaks for its parent");

    routes.set("/moved", { status: 302, location: "/.well-known/agent.json" });
    d = await discover([`${origin}/moved`], { cwd: REPO, fetch: globalThis.fetch, sdk: S() });
    assert.match(d.unreadable[0]?.problem ?? "", /could not be fetched \(network error, redirect/);
    let called = 0;
    d = await discover(["http://agents.example"], { cwd: REPO, fetch: async () => (called++, new Response("{}")), sdk: S() });
    assert.deepEqual([called, d.unreadable[0]?.problem], [0, "only https is fetched (plain http only on this machine's loopback)"]);
  } finally {
    server.close();
  }
});

test("CLI: exit 0 with a match and the files written, 1 on NO MATCH, 2 on a policy with an unknown field", { skip }, () => {
  const dir = tmp("scout-cli-");
  const r = cli(["discover", ...FIX.map((f) => join(REPO, f)), "--policy", join(REPO, "fixtures", "buyer-policy.json"), "--now", "2026-12-09T12:00:00Z"], dir);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /QUALIFIED #1 {2}qwen-midprice\.sellers\.example/);
  assert.match(r.stdout, /REJECTED {6}llama-premium\.sellers\.example {5}PRICE_OVER_CAP \$0\.40 > \$0\.10/);
  assert.match(r.stdout, /Registry: {2}\.bloom\/agent-registry\.jsonl: 6 added, 0 already known, 2 not indexed/);
  const memo = JSON.parse(readFileSync(join(dir, "scout-match-discovery", "qualification-memo.json"), "utf8")) as QualificationMemo;
  const intent = JSON.parse(readFileSync(join(dir, "scout-match-discovery", "qualified-intent.json"), "utf8"));
  assert.deepEqual([memo.inspection, memo.selected?.intentHash, intentIntact(intent, S().canonicalize)], ["zero-thought-deterministic", intent.intentHash, true]);
  assert.ok(!readFileSync(join(dir, "scout-match-discovery", "qualification-memo.json"), "utf8").includes(dir), "no machine path in the memo");

  const strict = write(dir, "strict.json", { ...BUYER_POLICY, maxPriceUsd: 0.001 });
  const none = cli(["discover", ...FIX.map((f) => join(REPO, f)), "--policy", strict, "--no-registry"], dir);
  assert.equal(none.status, 1, none.stdout + none.stderr);
  assert.match(none.stdout, /NO MATCH: no agent met the buyer policy/);
  assert.ok(!existsSync(join(dir, "scout-match-discovery", "qualified-intent.json")), "an earlier run's intent is removed");

  const typo = write(dir, "typo.json", { ...BUYER_POLICY, maxPriceUSD: 5 });
  const bad = cli(["discover", ...FIX.map((f) => join(REPO, f)), "--policy", typo], dir);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /\$\.maxPriceUSD: unknown field/);
  assert.throws(() => parseBuyerPolicy({ ...BUYER_POLICY, trustedKeys: { a: "short" } }), PolicyError);
});
