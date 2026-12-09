import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * The whole black-box chain through the three real CLIs, by running scripts/black-box-demo.ts, which asserts each
 * of its outcomes. Needs bloom-boundary (with --intent) and bloom-gate (with attest --black-box) beside this
 * repository, or BLOOM_BOUNDARY_DIR / BLOOM_GATE_DIR, and a bloom-exchange clone; without them it skips and says so.
 */
const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const EX = resolve(process.env.BLOOM_EXCHANGE_DIR ?? join(REPO, "..", "bloom-exchange"));
const KIT = resolve(process.env.BLOOM_BOUNDARY_DIR ?? (["bloom-boundary", "bloom-boundary-kit"].map((n) => join(REPO, "..", n)).find((d) => existsSync(d)) ?? join(REPO, "..", "bloom-boundary")));
const GATE = resolve(process.env.BLOOM_GATE_DIR ?? join(REPO, "..", "bloom-gate"));
const need: [string, string][] = [
  [join(EX, "packages", "sdk", "src", "verify.ts"), "a bloom-exchange clone"],
  [join(KIT, "src", "posture", "intent.ts"), "bloom-boundary with --intent"],
  [join(GATE, "src", "chain.js"), "bloom-gate with attest --black-box"],
];
const missing = need.filter(([f]) => !existsSync(f)).map(([, what]) => what);

test("black-box chain end to end: discover, lock, re-check and attest PROVEN with the chain; a spoofed key, an injected tool and a stale tree are each caught", { skip: missing.length ? `needs ${missing.join(", ")} beside bloom-scout` : false }, () => {
  const env: NodeJS.ProcessEnv = { ...process.env, BLOOM_EXCHANGE_DIR: EX, BLOOM_BOUNDARY_DIR: KIT, BLOOM_GATE_DIR: GATE };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, [join(REPO, "scripts", "black-box-demo.ts")], { env, encoding: "utf8", timeout: 300_000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.stderr, "", "no warning, no error");
  for (const re of [
    /QUALIFIED #1 {2}qwen-midprice\.sellers\.example/,
    /Intent lock: qwen-midprice\.sellers\.example/,
    /chain: {6}intent [0-9a-f]{12} -> boundary [0-9a-f]{12} \(PASS, re-checked against lock [0-9a-f]{12}\) -> final tree [0-9a-f]{10}/,
    /inspection: zero-thought-deterministic: no prompt, transcript or model output is an input/,
    /verdict: {4}PROVEN/,
    /result: {5}VALID, PROVEN/,
    /KEY_CHANGED: registry pinned/,
    /CHAIN_BROKEN: the --intent record hashes to/,
    /DRIFT_ADDED +intent:qwen-midprice\.sellers\.example\/tool:export_history/,
    /verdict: {4}UNPROVEN: BOUNDARY_BLOCKED, INTENT_MISMATCH/,
    /STALE_PROOF: the working tree is now/,
    /All \d+ checked outcomes as asserted/,
  ])
    assert.match(r.stdout, re);
});
