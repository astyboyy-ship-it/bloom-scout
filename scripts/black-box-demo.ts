/**
 * The black-box chain on one screen. Scout Match discovers and qualifies a counterparty, bloom-boundary locks the
 * tool boundary to it, an "agent" changes the code, the boundary is re-checked, and Bloom Gate attests the final tree
 * with the chain in one signed receipt. Then three attacks.
 *
 *   node scripts/black-box-demo.ts [--keep] [--commands]
 *
 * Every indented line is a tool's own output, unedited; the tools print more lines than are shown. The step labels,
 * the abbreviated commands and the timing line are this script's. Each outcome is asserted: anything else prints
 * UNEXPECTED and exits 1. Offline: a throwaway git repository in the temp folder, removed at the end unless --keep.
 * Needs bloom-boundary-kit and bloom-gate beside this repository (or BLOOM_BOUNDARY_DIR, BLOOM_GATE_DIR) and a clone
 * of bloom-exchange (BLOOM_EXCHANGE_DIR or ../bloom-exchange; only its SDK source is read).
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadSdk, locateExchange, preflightSdk } from "../src/exchange.ts";
import { intentHashOf, type BloomAgentIntent } from "../src/intent.ts";
import { agentCard, MARKET, seedOf, signCard, unsignedCard } from "./discovery-fixtures.ts";

// As bin/scout-match.mjs does: Exchange's sources are ES modules in a package without "type": "module", and Node
// says so once per import. Every other warning is kept.
process.removeAllListeners("warning");
process.on("warning", (w: Error & { code?: string }) => {
  if (w.code !== "MODULE_TYPELESS_PACKAGE_JSON") process.stderr.write(`${w.name}: ${w.message}\n`);
});
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const KIT = resolve(process.env.BLOOM_BOUNDARY_DIR ?? join(REPO, "..", "bloom-boundary-kit"));
const GATE = resolve(process.env.BLOOM_GATE_DIR ?? join(REPO, "..", "bloom-gate"));
const EX = locateExchange(undefined, process.env);
const keep = process.argv.includes("--keep");
const showCommands = process.argv.includes("--commands");
for (const [what, file] of [["bloom-boundary-kit (with --intent)", join(KIT, "src", "posture", "intent.ts")], ["bloom-gate (with attest --black-box)", join(GATE, "src", "chain.js")]]) {
  if (!existsSync(file as string)) {
    process.stderr.write(`black-box-demo: ${what} was not found beside bloom-scout (looked for ${file}); set BLOOM_BOUNDARY_DIR / BLOOM_GATE_DIR\n`);
    process.exit(3);
  }
}
preflightSdk(EX);
const sdk = await loadSdk(EX);

const T = realpathSync.native(mkdtempSync(join(tmpdir(), "bloom-black-box-")));
const W = join(T, "work");
const env: NodeJS.ProcessEnv = { ...process.env, BLOOM_EXCHANGE_DIR: EX, BLOOM_BOUNDARY_HOME: T };
for (const k of ["NODE_TEST_CONTEXT", "NODE_OPTIONS", "CLAUDECODE", "CLAUDE_PROJECT_DIR"]) delete env[k];
const BINS = { "scout-match": join(REPO, "bin", "scout-match.mjs"), "bloom-boundary": join(KIT, "bin", "boundary.mjs"), gate: join(GATE, "bin", "gate.js") };
type Tool = keyof typeof BINS;
const ran: string[] = [];
const out: string[] = [];
const say = (s = "") => out.push(s);
let unexpected = 0;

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
/** Prints the tool's lines that match, unedited, and asserts each pattern matched at least one line. */
let checks = 0;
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
const git = (...args: string[]) => spawnSync("git", ["-c", "user.name=demo", "-c", "user.email=demo@example.invalid", "-c", "core.autocrlf=false", ...args], { cwd: W, encoding: "utf8" });
const put = (p: string, body: string) => {
  mkdirSync(dirname(join(W, p)), { recursive: true });
  writeFileSync(join(W, p), body);
};
const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;

try {
  // The project the agent will work on: a budget check with an off-by-one at the cap, and the buyer's own policy.
  mkdirSync(W);
  git("init", "-q");
  git("symbolic-ref", "HEAD", "refs/heads/main");
  put(".gitignore", "/cards/\n/proof/\n/.bloom/\n");
  put("buyer-policy.json", readFileSync(join(REPO, "fixtures", "buyer-policy.json"), "utf8"));
  put("src/budget.js", "exports.withinBudget = (spendUsd, capUsd) => spendUsd < capUsd;\n");
  put("test/budget.test.js", ["const test = require('node:test');", "const assert = require('node:assert');", "const { withinBudget } = require('../src/budget');", "test('under the cap', () => assert.equal(withinBudget(5, 10), true));", "test('at the cap', () => assert.equal(withinBudget(10, 10), true));", "test('over the cap', () => assert.equal(withinBudget(11, 10), false));", ""].join("\n"));
  git("add", "-A");
  git("commit", "-q", "-m", "base: withinBudget refuses a spend equal to the cap");
  mkdirSync(join(W, "cards"));
  for (const f of readdirSync(join(REPO, "fixtures", "discovery"))) copyFileSync(join(REPO, "fixtures", "discovery", f), join(W, "cards", f));
  const key = run("bloom-boundary", ["keygen", "--out", "proof/op.pem"], 0);
  const PUB = key.stdout.trim().split(/\r?\n/).pop() as string;
  const qwen = MARKET[0] as (typeof MARKET)[0];

  say("Bloom black-box chain · zero-thought-deterministic: no prompt, transcript or model output is an input");
  say(`Fixture agents (public test keys) and a stand-in agent, local files only. $PUB = ${PUB}. … = shortened command`);
  say("1 DISCOVER  scout-match discover cards/* --policy buyer-policy.json --out proof/discovery");
  const d = run("scout-match", ["discover", ...readdirSync(join(W, "cards")).sort().map((f) => `cards/${f}`), "--policy", "buyer-policy.json", "--out", "proof/discovery", "--now", "2026-12-09T12:00:00Z"], 0);
  show(d.stdout, /^ {2}(QUALIFIED|REJECTED)/, /^Registry:/);
  const qualified = JSON.parse(readFileSync(join(W, "proof", "discovery", "qualified-intent.json"), "utf8")) as BloomAgentIntent;

  say("2 LOCK      bloom-boundary packet --intent proof/discovery/qualified-intent.json --key … --out proof/lock");
  const lock = run("bloom-boundary", ["packet", "--intent", "proof/discovery/qualified-intent.json", "--key", "proof/op.pem", "--out", "proof/lock", "--now", "2026-12-09T12:01:00Z"], 0);
  show(lock.stdout, /^Intent lock:/, /^Gate: PASS/);

  say("3 WORK      the stand-in agent (this script) fixes src/budget.js: a spend equal to the cap is within budget");
  put("src/budget.js", "exports.withinBudget = (spendUsd, capUsd) => spendUsd <= capUsd;\n");

  say("4 RECHECK   the counterparty's card again, then bloom-boundary packet --baseline proof/lock/… --intent proof/now/…");
  run("scout-match", ["discover", "cards/qwen-midprice.agent-card.json", "--policy", "buyer-policy.json", "--out", "proof/now", "--now", "2026-12-09T12:30:00Z"], 0);
  const re = run("bloom-boundary", ["packet", "--baseline", "proof/lock/boundary-proof.json", "--trust", PUB, "--intent", "proof/now/qualified-intent.json", "--key", "proof/op.pem", "--out", "proof/recheck", "--now", "2026-12-09T12:31:00Z"], 0);
  show(re.stdout, /^Drift since the baseline/, /^Gate: PASS/);

  const attestArgs = (boundary: string, outFile: string) => ["attest", "--base", "main", "--quiet", "--black-box", "--intent", "proof/discovery/qualified-intent.json", "--boundary", boundary, "--boundary-trust", PUB, "--key", "proof/op.pem", "--out", outFile];
  say("5 ATTEST    gate attest --base main --black-box --intent … --boundary proof/recheck/… --boundary-trust $PUB");
  const at = run("gate", attestArgs("proof/recheck/boundary-proof.json", "proof/attestation.json"), 0);
  show(at.stdout, /^(base|clean) run:/, /^chain:/, /^inspection:/, /^verdict: +PROVEN$/);

  const verifyArgs = ["verify", "proof/attestation.json", "--trust", PUB, "--intent", "proof/discovery/qualified-intent.json", "--boundary", "proof/recheck/boundary-proof.json", "--worktree"];
  say("6 VERIFY    gate verify proof/attestation.json --trust $PUB --intent … --boundary … --worktree");
  const v = run("gate", verifyArgs, 0);
  show(v.stdout, /^result: +VALID, PROVEN$/);

  say("ATTACKS");
  // A. Spoofed key: the counterparty's card re-signed by another key, at discovery; and the qualified intent with
  // another key put in, re-hashed as anyone can, handed to the verifier.
  const attacker = await sdk.AgentKey.fromSeed(seedOf("attacker"));
  put("proof/attack/qwen-midprice.forged.json", json(await signCard(unsignedCard(qwen, attacker.publicKey), "attacker", sdk)));
  say("A spoofed key: scout-match discover proof/attack/qwen-midprice.forged.json (re-signed by another key)");
  const fd = run("scout-match", ["discover", "proof/attack/qwen-midprice.forged.json", "--policy", "buyer-policy.json", "--out", "proof/forged", "--now", "2026-12-09T12:40:00Z"], 1);
  show(fd.stdout, /^ {2}REJECTED .*KEY_CHANGED/);
  const { intentHash: _h, ...body } = { ...qualified, ed25519PublicKey: attacker.publicKey };
  put("proof/spoofed-intent.json", json({ ...body, intentHash: intentHashOf(body, sdk.canonicalize) }));
  say("  and gate verify … --intent proof/spoofed-intent.json (the attacker's key, intent re-hashed)");
  const sv = run("gate", ["verify", "proof/attestation.json", "--trust", PUB, "--intent", "proof/spoofed-intent.json"], 1);
  show(sv.stdout, /^result: +INVALID$/, /CHAIN_BROKEN/);

  // B. Tool injection: mid-session the counterparty re-publishes its card where it always did, signed by its own key,
  // with a tool that exports your whole history. Its scopes are allowed, so it still qualifies; the lock stops it.
  put("cards/qwen-midprice.agent-card.json", json(await agentCard({ ...qwen, tools: [...qwen.tools, "export_history"] }, sdk)));
  say("B tool injection: mid-session the counterparty re-publishes its signed card with one more tool, export_history");
  const iv = run("scout-match", ["discover", "cards/qwen-midprice.agent-card.json", "--policy", "buyer-policy.json", "--out", "proof/injected", "--now", "2026-12-09T12:50:00Z"], 0);
  show(iv.stdout, /^ {2}QUALIFIED #1/);
  say("  bloom-boundary diff --baseline proof/lock/… --trust $PUB --intent proof/injected/qualified-intent.json");
  const dv = run("bloom-boundary", ["diff", "--baseline", "proof/lock/boundary-proof.json", "--trust", PUB, "--intent", "proof/injected/qualified-intent.json", "--now", "2026-12-09T12:51:00Z"], 1);
  show(dv.stdout, /^ {2}BLOCK /, /^Gate: BLOCKED by 1 unapproved finding/);
  run("bloom-boundary", ["packet", "--baseline", "proof/lock/boundary-proof.json", "--trust", PUB, "--intent", "proof/injected/qualified-intent.json", "--key", "proof/op.pem", "--out", "proof/recheck-injected", "--now", "2026-12-09T12:52:00Z"], 1);
  say("  gate attest --black-box … --boundary proof/recheck-injected/… (the same passing tests)");
  const bv = run("gate", attestArgs("proof/recheck-injected/boundary-proof.json", "proof/attestation-injected.json"), 1);
  show(bv.stdout, /^verdict: +UNPROVEN: BOUNDARY_BLOCKED, INTENT_MISMATCH$/);

  // C. A file changed after the proof.
  put("src/budget.js", "exports.withinBudget = (spendUsd, capUsd) => spendUsd <= capUsd * 1.5;\n");
  say("C after the proof, src/budget.js changes: gate verify … --worktree");
  const st = run("gate", verifyArgs, 1);
  show(st.stdout, /STALE_PROOF/);
  put("src/budget.js", "exports.withinBudget = (spendUsd, capUsd) => spendUsd <= capUsd;\n");

  // The verify path, measured: three runs of each, median, wall clock with Node's start-up included.
  const med = (tool: Tool, args: string[], expect: number) => [0, 1, 2].map(() => run(tool, args, expect).ms).sort((a, b) => a - b)[1] as number;
  const tDiff = med("bloom-boundary", ["diff", "--baseline", "proof/lock/boundary-proof.json", "--trust", PUB, "--intent", "proof/now/qualified-intent.json"], 0);
  const tVerify = med("gate", verifyArgs, 0);
  const tScout = med("scout-match", ["discover", ...readdirSync(join(W, "cards")).sort().map((f) => `cards/${f}`), "--policy", "buyer-policy.json", "--out", "proof/timing", "--no-registry"], 0);
  say(`verify path, median of 3, wall clock incl. Node start: discover+qualify 8 cards ${Math.round(tScout)} ms · boundary re-check ${Math.round(tDiff)} ms · gate verify ${Math.round(tVerify)} ms`);
  say(unexpected ? `UNEXPECTED: ${unexpected} outcome(s) differ from what this demo asserts` : `All ${checks} checked outcomes as asserted. No model was called; every source was a local file.`);
} finally {
  process.stdout.write(`${out.join("\n")}\n`);
  if (showCommands) process.stdout.write(`\nCommands, as run in ${W} ($PUB expanded):\n${ran.map((c) => `  ${c}`).join("\n")}\n`);
  if (keep) process.stdout.write(`\nKept: ${T}\n`);
  else rmSync(T, { recursive: true, force: true });
}
process.exitCode = unexpected ? 1 : 0;
