import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BUYER_POLICY, MARKET, seedOf, signCard, unsignedCard } from "../scripts/discovery-fixtures.ts";
import { loadSdk, type Sdk } from "../src/exchange.ts";
import { readRegistry, RegistryError } from "../src/registry.ts";

/** Key rotation and revocation in the registry, through the real CLI. Needs only Bloom Exchange's SDK source. */
const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const BIN = join(REPO, "bin", "scout-match.mjs");
const EX = resolve(process.env.BLOOM_EXCHANGE_DIR ?? join(REPO, "..", "bloom-exchange"));
const skip = existsSync(join(EX, "packages", "sdk", "src", "verify.ts")) ? false : `no bloom-exchange checkout at ${EX} (set BLOOM_EXCHANGE_DIR)`;
const sdk: Sdk | null = skip ? null : await loadSdk(EX);
const S = () => sdk as Sdk;
const env: NodeJS.ProcessEnv = { ...process.env, BLOOM_EXCHANGE_DIR: EX };
delete env.NODE_TEST_CONTEXT;
const cli = (args: string[], cwd: string) => spawnSync(process.execPath, [BIN, ...args], { cwd, env, encoding: "utf8", timeout: 60_000 });
const QWEN = MARKET[0] as (typeof MARKET)[0];
const AGENT = "qwen-midprice.sellers.example";

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "scout-keys-"));
  writeFileSync(join(dir, "policy.json"), JSON.stringify(BUYER_POLICY));
  const keyOf = async (label: string) => (await S().AgentKey.fromSeed(seedOf(label))).publicKey;
  const card = async (label: string) => {
    const name = `${label}.json`;
    writeFileSync(join(dir, name), JSON.stringify(await signCard(unsignedCard(QWEN, await keyOf(label)), label, S())));
    return name;
  };
  const discover = (file: string, out: string) => cli(["discover", file, "--policy", "policy.json", "--out", out, "--now", "2026-12-09T12:00:00Z"], dir);
  return { dir, keyOf, card, discover };
}

test("parity vector: Exchange's canonical JSON gives the idempotency key 91ddabeb…4636 for (bloom-witness/1, FIA2…, settlement, pay_001), as bloom-boundary and Bloom Gate do", { skip }, () => {
  const v = { ns: "bloom-witness/1", issuer: "FIA2XyB-Ftc2hEAu57kkCE1IAIJYVVto28CcTYhENqk", kind: "settlement", ref: "pay_001" };
  assert.equal(createHash("sha256").update(S().canonicalize(v), "utf8").digest("hex"), "91ddabebe9355e2467a03ec887354ac3bd187ded0cd0c6d58895b77cf7d74636");
});

test("rotate: an explicit entry pins the new key at epoch 1; the retired key is STALE_EPOCH, never re-pinned; the same rotation again appends nothing", { skip }, async () => {
  const s = await setup();
  assert.equal(s.discover(await s.card("qwen-midprice"), "d0").status, 0);
  const newKey = await s.keyOf("qwen-rotated");
  const before = cli(["discover", await s.card("qwen-rotated"), "--policy", "policy.json", "--out", "d1"], s.dir);
  assert.match(before.stdout, /KEY_CHANGED: registry pinned/, "before a rotation, another key is KEY_CHANGED");
  const rot = cli(["registry", "rotate", AGENT, "--key", newKey, "--reason", "scheduled rotation, announced 2026-12-01", "--now", "2026-12-09T12:10:00Z"], s.dir);
  assert.equal(rot.status, 0, rot.stdout + rot.stderr);
  assert.match(rot.stdout, /^ROTATED qwen-midprice\.sellers\.example: pins \S{12}… at key epoch 1; retired \S{12}…; entry 1 in \.bloom\/agent-registry\.jsonl/);
  assert.match(cli(["registry", "rotate", AGENT, "--key", newKey, "--reason", "again"], s.dir).stdout, /^DUPLICATE_IGNORED qwen-midprice\.sellers\.example: \S{12}… is already its pinned key; nothing appended \(epoch 1\)/);
  const fresh = s.discover("qwen-rotated.json", "d2");
  assert.equal(fresh.status, 0, fresh.stdout);
  assert.match(fresh.stdout, /QUALIFIED #1 {2}qwen-midprice\.sellers\.example/);
  const old = s.discover("qwen-midprice.json", "d3");
  assert.equal(old.status, 1);
  assert.match(old.stdout, /REJECTED {6}qwen-midprice\.sellers\.example {2}STALE_EPOCH: \S{12}… was retired; the registry is at key epoch 1/);
  const back = cli(["registry", "rotate", AGENT, "--key", await s.keyOf("qwen-midprice"), "--reason", "roll back"], s.dir);
  assert.equal(back.status, 2);
  assert.match(back.stderr, /was retired from qwen-midprice\.sellers\.example before: a retired key never comes back \(STALE_EPOCH\)/);
  const v = cli(["registry", "verify"], s.dir);
  assert.match(v.stdout, /^VALID \.bloom\/agent-registry\.jsonl: 3 entries, 1 agent\(s\)/);
  assert.match(v.stdout, /qwen-midprice\.sellers\.example {2}key \S{12}… {2}epoch 1 {2}retired \S{12}…/);
});

test("revoke: every card for the agent is KEY_REVOKED and never indexed; revoking again appends nothing; a rotation pins a new key at the next epoch", { skip }, async () => {
  const s = await setup();
  assert.equal(s.discover(await s.card("qwen-midprice"), "d0").status, 0);
  const rev = cli(["registry", "revoke", AGENT, "--reason", "key reported stolen", "--now", "2026-12-09T12:20:00Z"], s.dir);
  assert.equal(rev.status, 0, rev.stdout + rev.stderr);
  assert.match(rev.stdout, /^REVOKED qwen-midprice\.sellers\.example: no key pinned at key epoch 1/);
  assert.match(cli(["registry", "revoke", AGENT, "--reason", "again"], s.dir).stdout, /^DUPLICATE_IGNORED qwen-midprice\.sellers\.example: already revoked/);
  for (const label of ["qwen-midprice", "qwen-new"]) {
    const r = s.discover(label === "qwen-midprice" ? "qwen-midprice.json" : await s.card(label), `r-${label}`);
    assert.match(r.stdout, /KEY_REVOKED at key epoch 1/, label);
    assert.match(r.stdout, /0 added, 0 already known, 1 not indexed/, label);
  }
  const rot = cli(["registry", "rotate", AGENT, "--key", await s.keyOf("qwen-new"), "--reason", "re-keyed after the theft"], s.dir);
  assert.match(rot.stdout, /pins \S{12}… at key epoch 2; retired none/);
  assert.equal(s.discover("qwen-new.json", "ok").status, 0);
  assert.equal(cli(["registry", "rotate", "nobody.example", "--key", await s.keyOf("x"), "--reason", "x"], s.dir).status, 2, "an agent the registry never saw cannot be rotated");
});

test("registry: a key entry that does not follow from the identity before it is refused, even with every hash recomputed", { skip }, async () => {
  const s = await setup();
  assert.equal(s.discover(await s.card("qwen-midprice"), "d0").status, 0);
  cli(["registry", "revoke", AGENT, "--reason", "test"], s.dir);
  const file = join(s.dir, ".bloom", "agent-registry.jsonl");
  const lines = readFileSync(file, "utf8").trimEnd().split("\n");
  const e = JSON.parse(lines[1] as string);
  e.epoch = 5;
  const { hash: _h, ...body } = e;
  e.hash = createHash("sha256").update(S().canonicalize(body), "utf8").digest("hex");
  writeFileSync(file, `${lines[0]}\n${JSON.stringify(e)}\n`);
  assert.throws(() => readRegistry(file, S().canonicalize), (x: unknown) => x instanceof RegistryError && /line 2 is a revocation that does not follow from the identity before it/.test(x.message));
  assert.equal(cli(["registry", "verify"], s.dir).status, 2);
});

test("registry: two discoveries writing at once both land, in one valid chain (a lock serializes the writers)", { skip }, async () => {
  const s = await setup();
  const cards = readdirSync(join(REPO, "fixtures", "discovery")).filter((f) => f.endsWith(".agent-card.json")).sort().map((f) => join(REPO, "fixtures", "discovery", f));
  const run = (files: string[], out: string) =>
    new Promise<number | null>((done) => spawn(process.execPath, [BIN, "discover", ...files, "--policy", "policy.json", "--out", out], { cwd: s.dir, env, stdio: "ignore" }).on("exit", done));
  const codes = await Promise.all([run(cards.slice(0, 3), "a"), run(cards.slice(3), "b")]);
  assert.ok(codes.every((c) => c === 0 || c === 1), String(codes));
  const { entries } = readRegistry(join(s.dir, ".bloom", "agent-registry.jsonl"), S().canonicalize);
  assert.equal(new Set(entries.map((x) => x.agentId)).size, entries.length);
  assert.equal(entries.length, 5, "every signed card from both runs is indexed: 5 of the 6 cards are signed");
  assert.ok(!existsSync(join(s.dir, ".bloom", "agent-registry.jsonl.lock")), "the lock is released");
});
