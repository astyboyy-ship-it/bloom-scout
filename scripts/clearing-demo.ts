/**
 * Act 2 of the black-box chain, on one screen: authority and the outside world. It runs scripts/black-box-demo.ts
 * (Act 1, unchanged) to build and prove a chain, then hands a narrowed lease down from the lock, records the
 * counterparty's tool receipt and the payment rail's settlement in the witness ledger, runs `gate verify`, and asks
 * the clearing decision whether to pay. Then seven attacks (D to J).
 *
 *   node scripts/clearing-demo.ts [--keep] [--commands]
 *
 * Every indented line is a tool's own output, unedited (or the memo's first sentence, read from the file the tool
 * wrote); the step labels and the timing line are this script's. Each outcome is asserted: anything else prints
 * UNEXPECTED and exits 1. Needs what Act 1 needs, and the kit's lease, witness and clear: scripts/siblings.ts checks
 * them first and names the fix (exit 3).
 */
import { spawnSync } from "node:child_process";
import { createPrivateKey, createPublicKey } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { BloomAgentIntent } from "../src/intent.ts";
import { seedOf } from "./discovery-fixtures.ts";
import { EX, GATE, KIT, preflightChain } from "./siblings.ts";

process.removeAllListeners("warning");
process.on("warning", (w: Error & { code?: string }) => {
  if (w.code !== "MODULE_TYPELESS_PACKAGE_JSON") process.stderr.write(`${w.name}: ${w.message}\n`);
});
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const keep = process.argv.includes("--keep");
const showCommands = process.argv.includes("--commands");
preflightChain("clearing-demo", [
  { repo: "bloom-boundary-kit", file: "src/authority/clear.ts", what: "lease, witness and clear" },
  { repo: "bloom-boundary-kit", file: "src/posture/intent.ts", what: "packet --intent" },
  { repo: "bloom-gate", file: "src/chain.js", what: "attest --black-box" },
]);
const env: NodeJS.ProcessEnv = { ...process.env, BLOOM_EXCHANGE_DIR: EX, BLOOM_BOUNDARY_DIR: KIT, BLOOM_GATE_DIR: GATE };
for (const k of ["NODE_TEST_CONTEXT", "NODE_OPTIONS", "CLAUDECODE", "CLAUDE_PROJECT_DIR"]) delete env[k];

const act1 = spawnSync(process.execPath, [join(REPO, "scripts", "black-box-demo.ts"), "--keep"], { env, encoding: "utf8", timeout: 600_000 });
const kept = /^Kept: (.+)$/m.exec(act1.stdout)?.[1]?.trim();
const act1Checks = /^All (\d+) checked outcomes as asserted/m.exec(act1.stdout)?.[1];
if (act1.status !== 0 || !kept || !act1Checks) {
  process.stdout.write(`UNEXPECTED: Act 1 did not finish as asserted (exit ${act1.status})\n${act1.stdout.split("\n").slice(-8).join("\n")}\n${act1.stderr}`);
  if (kept) rmSync(kept, { recursive: true, force: true });
  process.exit(1);
}
const T = kept;
const W = join(T, "work");
env.BLOOM_BOUNDARY_HOME = T;
const BINS = { "bloom-boundary": join(KIT, "bin", "boundary.mjs"), gate: join(GATE, "bin", "gate.js") };
type Tool = keyof typeof BINS;
const ran: string[] = [];
const out: string[] = [];
const say = (s = "") => out.push(s);
let unexpected = 0;
let checks = 0;

function run(tool: Tool, args: string[], expect: number): { stdout: string; ms: number } {
  ran.push(`${tool} ${args.join(" ")}`);
  const t0 = performance.now();
  const r = spawnSync(process.execPath, [BINS[tool], ...args], { cwd: W, env, encoding: "utf8", timeout: 180_000 });
  const ms = performance.now() - t0;
  if (r.status !== expect) {
    unexpected++;
    say(`  UNEXPECTED: ${tool} exited ${r.status}, expected ${expect}`);
    for (const l of `${r.stdout}${r.stderr}`.trim().split("\n").slice(-6)) say(`  | ${l}`);
  }
  return { stdout: r.stdout, ms };
}
function show(stdout: string, ...patterns: RegExp[]) {
  checks += patterns.length;
  const lines = stdout.split(/\r?\n/);
  for (const l of lines) if (patterns.some((p) => p.test(l))) say(`    ${l.replace(/^\s+/, "")}`);
  for (const p of patterns)
    if (!lines.some((l) => p.test(l))) {
      unexpected++;
      say(`  UNEXPECTED: no line matched ${p}`);
    }
}
const put = (p: string, v: unknown) => {
  mkdirSync(dirname(join(W, p)), { recursive: true });
  writeFileSync(join(W, p), typeof v === "string" ? v : `${JSON.stringify(v, null, 2)}\n`);
  return p;
};
const PKCS8_ED25519 = Buffer.from("302e020100300506032b657004220420", "hex");
const pemOfSeed = (seed: string) => createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, Buffer.from(seed, "base64url")]), format: "der", type: "pkcs8" }).export({ format: "pem", type: "pkcs8" }).toString();
const publicOfPem = (pem: string) => (createPublicKey(pem).export({ format: "jwk" }) as { x: string }).x;

try {
  const PUB = publicOfPem(readFileSync(join(W, "proof", "op.pem"), "utf8"));
  const intent = JSON.parse(readFileSync(join(W, "proof", "discovery", "qualified-intent.json"), "utf8")) as BloomAgentIntent;
  const att = JSON.parse(readFileSync(join(W, "proof", "attestation.json"), "utf8")) as { chain: { boundary: { digest: string }; final_tree: string } };
  // The counterparty signs its own receipts: its fixture key, whose seed is public (see discovery-fixtures.ts).
  put("proof/qwen.pem", pemOfSeed(seedOf("qwen-midprice")));
  if (publicOfPem(readFileSync(join(W, "proof", "qwen.pem"), "utf8")) !== intent.ed25519PublicKey) throw new Error("the fixture seed does not give the intent's key");
  const RAIL = run("bloom-boundary", ["keygen", "--out", "proof/rail.pem"], 0).stdout.trim().split(/\r?\n/).pop() as string;
  run("bloom-boundary", ["keygen", "--out", "proof/stranger.pem"], 0);

  say("Bloom black-box chain · Act 2: authority, witnesses and the clearing decision · zero-thought-deterministic");
  say(`Act 1 proved the chain (${act1Checks} outcomes as asserted): intent ${intent.intentHash.slice(0, 12)} -> boundary ${att.chain.boundary.digest.slice(0, 12)} -> final tree ${att.chain.final_tree.slice(0, 10)}`);
  say(`$PUB = ${PUB} (operator) · $RAIL = ${RAIL} (payment rail) · … = shortened command`);

  put("proof/lease-request.json", { schema: "bloom-boundary-lease-request/1", lease_id: "task-42", tools: ["quote", "run_inference"], allowed_scopes: ["inference:run", "quote:read"], max_spend_usd: 0.05, not_before: "2026-12-09T12:00:00Z", not_after: "2026-12-09T13:00:00Z", epoch: 0 });
  say("7 LEASE     bloom-boundary lease issue --parent proof/lock/… --request proof/lease-request.json --ledger proof/ledger.jsonl …");
  const lease = run("bloom-boundary", ["lease", "issue", "--parent", "proof/lock/boundary-proof.json", "--trust", PUB, "--request", "proof/lease-request.json", "--key", "proof/op.pem", "--ledger", "proof/ledger.jsonl", "--out", "proof/lease.json", "--now", "2026-12-09T12:05:00Z"], 0);
  show(lease.stdout, /^LEASE ISSUED task-42/);
  const leaseDigest = (JSON.parse(readFileSync(join(W, "proof", "lease.json"), "utf8")) as { digest: string }).digest;

  const sign = (kind: string, ref: string, anchor: string, facts: unknown, at: string, key: string, file = ref) =>
    run("bloom-boundary", ["witness", "sign", "--kind", kind, "--ref", ref, "--anchor", anchor, "--facts", put(`proof/w/${file}.facts.json`, facts), "--observed-at", at, "--key", key, "--out", `proof/w/${file}.json`], 0);
  const tool = intent.tools.find((t) => t.name === "run_inference");
  sign("tool-receipt", "call-0001", `lease:${leaseDigest}`, { tool: "run_inference", tool_digest: tool?.digest, scopes: ["inference:run"] }, "2026-12-09T12:20:00Z", "proof/qwen.pem");
  sign("settlement", "pay-0001", `intent:${intent.intentHash}`, { amount_usd: 0.05, payee_key: intent.ed25519PublicKey }, "2026-12-09T12:40:00Z", "proof/rail.pem");
  const add = (ledger: string, files: string[], expect: number) => run("bloom-boundary", ["witness", "add", ...files, "--ledger", ledger, "--witness-trust", RAIL, "--intent", "proof/discovery/qualified-intent.json", "--now", "2026-12-09T12:41:00Z"], expect);
  say("8 WITNESS   the counterparty's signed receipt and the rail's signed callback: bloom-boundary witness add … --witness-trust $RAIL");
  show(add("proof/ledger.jsonl", ["proof/w/call-0001.json", "proof/w/pay-0001.json"], 0).stdout, /RECORDED +tool-receipt call-0001/, /RECORDED +settlement pay-0001/);

  say("9 VERIFY    gate verify proof/attestation.json --trust $PUB --intent … --boundary … --worktree");
  show(run("gate", ["verify", "proof/attestation.json", "--trust", PUB, "--intent", "proof/discovery/qualified-intent.json", "--boundary", "proof/recheck/boundary-proof.json", "--worktree"], 0).stdout, /^result: +VALID, PROVEN$/);

  const clear = (ledger: string, outDir: string, now: string, expect: number) =>
    run("bloom-boundary", ["clear", "--intent", "proof/discovery/qualified-intent.json", "--boundary", "proof/recheck/boundary-proof.json", "--trust", PUB, "--attestation", "proof/attestation.json", "--gate-trust", PUB, "--lease", "proof/lease.json", "--ledger", ledger, "--witness-trust", RAIL, "--require", "settlement", "--now", now, "--key", "proof/op.pem", "--out", outDir], expect);
  say("10 CLEAR    bloom-boundary clear … --lease proof/lease.json --ledger proof/ledger.jsonl --require settlement --now 12:45");
  const cleared = clear("proof/ledger.jsonl", "proof/decision", "2026-12-09T12:45:00Z", 0);
  show(cleared.stdout, /^CLEARING CLEARED · settlement CORRELATED_SETTLED \$0\.05 of \$0\.05/);
  show(readFileSync(join(W, "proof", "decision", "CLEARING_DECISION.md"), "utf8"), /may be paid: the work is PROVEN, the boundary held/);

  say("ATTACKS");
  say("D retry: the rail delivers pay-0001 again");
  const before = readFileSync(join(W, "proof", "ledger.jsonl"), "utf8");
  show(add("proof/ledger.jsonl", ["proof/w/pay-0001.json"], 0).stdout, /DUPLICATE_IGNORED +settlement pay-0001/, /^Ledger proof\/ledger\.jsonl: 0 recorded, 1 duplicate\(s\) ignored/);
  if (readFileSync(join(W, "proof", "ledger.jsonl"), "utf8") !== before) unexpected++, say("  UNEXPECTED: a duplicate changed the ledger");

  say("E the same payment id with another amount ($0.04), on a copy of the ledger, then clear");
  copyFileSync(join(W, "proof", "ledger.jsonl"), join(W, "proof", "ledger-e.jsonl"));
  sign("settlement", "pay-0001", `intent:${intent.intentHash}`, { amount_usd: 0.04, payee_key: intent.ed25519PublicKey }, "2026-12-09T12:42:00Z", "proof/rail.pem", "pay-0001-again");
  show(add("proof/ledger-e.jsonl", ["proof/w/pay-0001-again.json"], 1).stdout, /IDEMPOTENCY_CONFLICT settlement pay-0001: key [0-9a-f]{12} was first recorded at seq \d+ with another payload; flagged, not replaced/);
  show(clear("proof/ledger-e.jsonl", "proof/decision-e", "2026-12-09T12:45:00Z", 1).stdout, /^CLEARING UNPROVEN: IDEMPOTENCY_CONFLICT, WITNESS_MISSING/);

  say("F a callback signed by a key nobody pinned");
  sign("settlement", "pay-0002", `intent:${intent.intentHash}`, { amount_usd: 0.01, payee_key: intent.ed25519PublicKey }, "2026-12-09T12:43:00Z", "proof/stranger.pem");
  show(add("proof/ledger.jsonl", ["proof/w/pay-0002.json"], 1).stdout, /WITNESS_UNTRUSTED +settlement pay-0002: issuer \S{12}… is not pinned/);

  say("G a sub-lease under task-42 asking for $0.10 and job_status");
  put("proof/sub-request.json", { schema: "bloom-boundary-lease-request/1", lease_id: "sub-7", tools: ["quote", "job_status"], allowed_scopes: ["quote:read"], max_spend_usd: 0.1, not_before: "2026-12-09T12:10:00Z", not_after: "2026-12-09T12:50:00Z", epoch: 0 });
  const sub = run("bloom-boundary", ["lease", "issue", "--parent", "proof/lease.json", "--trust", PUB, "--request", "proof/sub-request.json", "--key", "proof/op.pem", "--ledger", "proof/ledger.jsonl", "--out", "proof/sub-7.json", "--now", "2026-12-09T12:10:00Z"], 1);
  show(sub.stdout, /^LEASE REFUSED: SCOPE_ESCALATION; nothing was written/, /SCOPE_ESCALATION tool:job_status/, /SCOPE_ESCALATION max_spend_usd: \$0\.1 is over the parent's cap of \$0\.05/);

  say("H too late, then revoked: clear at 13:05; lock the intent again at epoch 1 and check the old lease against it");
  show(clear("proof/ledger.jsonl", "proof/decision-h", "2026-12-09T13:05:00Z", 1).stdout, /^CLEARING UNPROVEN: LEASE_EXPIRED/);
  run("bloom-boundary", ["packet", "--intent", "proof/discovery/qualified-intent.json", "--epoch", "1", "--key", "proof/op.pem", "--out", "proof/lock-e1", "--now", "2026-12-09T13:06:00Z"], 0);
  show(run("bloom-boundary", ["lease", "verify", "proof/lease.json", "--trust", PUB, "--parent", "proof/lock-e1/boundary-proof.json"], 1).stdout, /STALE_EPOCH lease:task-42: issued under epoch 0; the lock in force is epoch 1/);

  say("I one line of a copy of the ledger edited by hand ($0.05 → $0.01)");
  copyFileSync(join(W, "proof", "ledger.jsonl"), join(W, "proof", "ledger-i.jsonl"));
  writeFileSync(join(W, "proof", "ledger-i.jsonl"), readFileSync(join(W, "proof", "ledger-i.jsonl"), "utf8").replace('"amount_usd":0.05', '"amount_usd":0.01'));
  show(clear("proof/ledger-i.jsonl", "proof/decision-i", "2026-12-09T12:45:00Z", 1).stdout, /^CLEARING INVALID: CHAIN_BROKEN/);

  say("J nothing settled yet: a ledger with only the tool receipt");
  add("proof/ledger-j.jsonl", ["proof/w/call-0001.json"], 0);
  show(clear("proof/ledger-j.jsonl", "proof/decision-j", "2026-12-09T12:45:00Z", 1).stdout, /^CLEARING UNPROVEN: WITNESS_MISSING · settlement WITNESS_MISSING \$0 of \$0\.05/);

  const times = [0, 1, 2].map(() => clear("proof/ledger.jsonl", "proof/decision-t", "2026-12-09T12:45:00Z", 0).ms).sort((a, b) => a - b);
  say(`clear, median of 3, wall clock incl. Node start: ${Math.round(times[1] as number)} ms`);
  say(unexpected ? `UNEXPECTED: ${unexpected} outcome(s) differ from what this demo asserts` : `All ${checks} checked outcomes as asserted. No model was called; every source was a local file.`);
} catch (e) {
  unexpected++;
  say(`UNEXPECTED: ${e instanceof Error ? e.message : String(e)}`);
} finally {
  process.stdout.write(`${out.join("\n")}\n`);
  if (showCommands) process.stdout.write(`\nCommands, as run in ${W} ($PUB and $RAIL expanded; Act 1's are printed by black-box-demo.ts --commands):\n${ran.map((c) => `  ${c}`).join("\n")}\n`);
  if (keep) process.stdout.write(`\nKept: ${T}\n`);
  else rmSync(T, { recursive: true, force: true });
}
process.exitCode = unexpected ? 1 : 0;
