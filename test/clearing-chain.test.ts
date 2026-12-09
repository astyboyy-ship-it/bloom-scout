import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * Act 2 end to end through the three real CLIs: scripts/clearing-demo.ts, which runs Act 1 first and asserts each of
 * its own outcomes. Needs bloom-boundary (with the authority commands) and bloom-gate (with attest --black-box)
 * beside this repository, or BLOOM_BOUNDARY_DIR / BLOOM_GATE_DIR, and a bloom-exchange clone; skips without them.
 */
const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const EX = resolve(process.env.BLOOM_EXCHANGE_DIR ?? join(REPO, "..", "bloom-exchange"));
const KIT = resolve(process.env.BLOOM_BOUNDARY_DIR ?? (["bloom-boundary", "bloom-boundary-kit"].map((n) => join(REPO, "..", n)).find((d) => existsSync(d)) ?? join(REPO, "..", "bloom-boundary")));
const GATE = resolve(process.env.BLOOM_GATE_DIR ?? join(REPO, "..", "bloom-gate"));
const need: [string, string][] = [
  [join(EX, "packages", "sdk", "src", "verify.ts"), "a bloom-exchange clone"],
  [join(KIT, "src", "authority", "clear.ts"), "bloom-boundary with lease, witness and clear"],
  [join(GATE, "src", "chain.js"), "bloom-gate with attest --black-box"],
];
const missing = need.filter(([f]) => !existsSync(f)).map(([, what]) => what);

test("Act 2 end to end: a narrowed lease, witnesses in the ledger, gate verify and a CLEARED decision; a retry, a conflict, an unpinned rail, an escalation, an expired and a revoked lease, a forged ledger and a missing settlement are each caught", { skip: missing.length ? `needs ${missing.join(", ")} beside bloom-scout` : false }, () => {
  const env: NodeJS.ProcessEnv = { ...process.env, BLOOM_EXCHANGE_DIR: EX, BLOOM_BOUNDARY_DIR: KIT, BLOOM_GATE_DIR: GATE };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, [join(REPO, "scripts", "clearing-demo.ts")], { env, encoding: "utf8", timeout: 600_000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.stderr, "", "no warning, no error");
  for (const re of [
    /^Act 1 proved the chain \(\d+ outcomes as asserted\)/m,
    /LEASE ISSUED task-42: tools quote, run_inference/,
    /RECORDED +settlement pay-0001/,
    /result: {5}VALID, PROVEN/,
    /CLEARING CLEARED · settlement CORRELATED_SETTLED \$0\.05 of \$0\.05/,
    /may be paid: the work is PROVEN/,
    /DUPLICATE_IGNORED +settlement pay-0001/,
    /CLEARING UNPROVEN: IDEMPOTENCY_CONFLICT, WITNESS_MISSING/,
    /WITNESS_UNTRUSTED +settlement pay-0002/,
    /LEASE REFUSED: SCOPE_ESCALATION; nothing was written/,
    /CLEARING UNPROVEN: LEASE_EXPIRED/,
    /STALE_EPOCH lease:task-42: issued under epoch 0; the lock in force is epoch 1/,
    /CLEARING INVALID: CHAIN_BROKEN · settlement UNVERIFIABLE/,
    /CLEARING UNPROVEN: WITNESS_MISSING · settlement WITNESS_MISSING/,
    /^All \d+ checked outcomes as asserted/m,
  ])
    assert.match(r.stdout, re);
});
