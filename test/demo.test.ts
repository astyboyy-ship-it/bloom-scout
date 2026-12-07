import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * End to end against a real Bloom Exchange checkout: BLOOM_EXCHANGE_DIR, or ../bloom-exchange. It must be on main
 * (or a branch that has its relay), with `npm ci` and `npm run build:packages` done. Without one this test skips and
 * says so; the qualification logic is covered without Exchange in qualify.test.ts.
 */
const HERE = dirname(fileURLToPath(import.meta.url));
const BIN = join(HERE, "..", "bin", "scout-match.mjs");
const EX = resolve(process.env.BLOOM_EXCHANGE_DIR ?? join(HERE, "..", "..", "bloom-exchange"));
const ready = ["packages/sdk/dist/index.js", "apps/relay/src/app.ts", "scripts/seed-sellers.ts", "node_modules/hono"].every((p) => existsSync(join(EX, p)));
const env = { ...process.env };
delete env.NODE_TEST_CONTEXT;
const run = (args: string[], cwd: string, extra: Record<string, string> = {}) => spawnSync(process.execPath, [BIN, ...args], { cwd, env: { ...env, BLOOM_EXCHANGE_DIR: EX, ...extra }, encoding: "utf8", timeout: 120_000 });

test("demo: discover, qualify, match, negotiate, dual-sign, clear and verify, on Exchange's own relay", { skip: ready ? false : `no prepared bloom-exchange checkout at ${EX} (set BLOOM_EXCHANGE_DIR)` }, () => {
  const dir = mkdtempSync(join(tmpdir(), "scout-match-"));
  const r = run(["demo"], dir);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /\| 1 \| qwen-midprice \| 55 USD \| QUALIFIED \|/);
  assert.match(r.stdout, /would have opened a room with mistral-small-context at 25 USD, which fails maxInputTokens 8000 < 32000/);
  assert.match(r.stdout, /Cleared at \*\*45 USD\*\*: 10 under the seller's ask of 55/);
  assert.match(r.stdout, /VERIFIED: buyer-side check valid, seller-side check valid, transcript intact/);
  assert.doesNotMatch(r.stderr, /MODULE_TYPELESS_PACKAGE_JSON/);
  const out = join(dir, "scout-match-out");
  for (const f of ["match-report.md", "session-recap.md", "dual-verification-checklist.md", "receipt.json", "buyer-opening.json", "seller-opening.json", "summary.json"]) assert.ok(existsSync(join(out, f)), f);
  const checklist = readFileSync(join(out, "dual-verification-checklist.md"), "utf8");
  assert.equal((checklist.match(/^- \[ \] /gm) ?? []).length, 12, "six items for each of the two humans");
  for (const f of ["match-report.md", "session-recap.md", "dual-verification-checklist.md", "summary.json"]) assert.ok(!readFileSync(join(out, f), "utf8").includes(dir), `${f} carries no machine path`);

  const buyerCheck = run(["verify", "scout-match-out/receipt.json", "--opening", "scout-match-out/buyer-opening.json"], dir);
  assert.deepEqual([buyerCheck.status, /^VALID: .*mandateBounds pass/m.test(buyerCheck.stdout)], [0, true], buyerCheck.stdout);
  const receipt = JSON.parse(readFileSync(join(out, "receipt.json"), "utf8"));
  receipt.receipt.priceAtomic = "44";
  writeFileSync(join(dir, "tampered.json"), JSON.stringify(receipt));
  const tampered = run(["verify", "tampered.json", "--opening", "scout-match-out/buyer-opening.json"], dir);
  assert.equal(tampered.status, 1);
  assert.match(tampered.stdout, /the receipt does not hash to the stated hash/);
  assert.equal(run(["demo"], dir).status, 0, "its own output folder is replaced");

  // No match: exit 1, a line that says so (no verdict on a transcript that never existed), and no stale receipt.
  const need = JSON.parse(readFileSync(join(HERE, "..", "fixtures", "need-inference.json"), "utf8"));
  writeFileSync(join(dir, "strict.json"), JSON.stringify({ ...need, minCompletedDeals: 1 }));
  const none = run(["demo", "--need", "strict.json"], dir);
  assert.equal(none.status, 1, none.stderr);
  assert.match(none.stdout, /NO MATCH: no counterparty met the need, so no room was opened and nothing was signed\./);
  assert.match(none.stdout, /Wrote scout-match-out: match-report\.md, session-recap\.md, dual-verification-checklist\.md, summary\.json\.\n/);
  assert.doesNotMatch(none.stdout, /VERIFIED|transcript intact/);
  for (const f of ["receipt.json", "buyer-opening.json", "seller-opening.json"]) assert.ok(!existsSync(join(out, f)), `${f} from the cleared run is gone`);
});

test("preflight names the missing piece and the command that fixes it, never a false 'not found'", () => {
  const nowhere = mkdtempSync(join(tmpdir(), "scout-noex-"));
  const missing = run(["demo"], nowhere, { BLOOM_EXCHANGE_DIR: join(nowhere, "bloom-exchange") });
  assert.equal(missing.status, 3);
  assert.match(missing.stderr, /Bloom Exchange was not found at .*\n {2}fix: git clone https:\/\/github\.com\/astyboyy-ship-it\/bloom-exchange beside bloom-scout/);
  const bare = join(nowhere, "bare");
  for (const p of ["packages/sdk/src", "apps/relay/src", "scripts"]) mkdirSync(join(bare, p), { recursive: true });
  for (const f of ["packages/sdk/src/index.ts", "apps/relay/src/app.ts", "scripts/seed-sellers.ts"]) writeFileSync(join(bare, f), "");
  const uninstalled = run(["demo"], nowhere, { BLOOM_EXCHANGE_DIR: bare });
  assert.deepEqual([uninstalled.status, /dependencies are not installed[\s\S]*fix: cd .* && npm ci/.test(uninstalled.stderr)], [3, true], uninstalled.stderr);
  mkdirSync(join(bare, "node_modules", "hono"), { recursive: true });
  const unbuilt = run(["demo"], nowhere, { BLOOM_EXCHANGE_DIR: bare });
  assert.deepEqual([unbuilt.status, /packages are not built[\s\S]*fix: cd .* && npm run build:packages/.test(unbuilt.stderr)], [3, true], unbuilt.stderr);
  const noRelay = join(nowhere, "norelay");
  mkdirSync(join(noRelay, "packages", "sdk", "src"), { recursive: true });
  writeFileSync(join(noRelay, "packages", "sdk", "src", "index.ts"), "");
  assert.match(run(["demo"], nowhere, { BLOOM_EXCHANGE_DIR: noRelay }).stderr, /has no relay \(apps\/relay\) or reference sellers/);
});

test("usage errors exit 2 and a malformed need file names every problem", { skip: ready ? false : "needs a prepared bloom-exchange checkout" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "scout-usage-"));
  assert.equal(run(["nope"], dir).status, 2);
  writeFileSync(join(dir, "need.json"), JSON.stringify({ name: "x", vertical: "api.inference", currency: "USD", ceilingAtomic: "abc" }));
  const bad = run(["demo", "--need", "need.json"], dir);
  assert.deepEqual([bad.status, /\$\.ceilingAtomic: an integer string/.test(bad.stderr)], [2, true]);
  assert.equal(run(["--help"], dir).status, 0);
});
