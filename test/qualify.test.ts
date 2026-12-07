import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { naivePick, NeedError, parseNeed, qualify, type Candidate } from "../src/qualify.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const need = parseNeed(JSON.parse(readFileSync(join(HERE, "..", "fixtures", "need-inference.json"), "utf8")));
const market = JSON.parse(readFileSync(join(HERE, "..", "fixtures", "market-inference.json"), "utf8")) as { sellers: { label: string; tags: string[]; spec: Record<string, unknown> }[] };
const price = (spec: Record<string, unknown>) => String(spec.unitPriceAtomic ?? spec.totalPriceAtomic);
const candidates: Candidate[] = market.sellers.map((s) => ({ intentId: s.label, owner: s.label, tags: s.tags, spec: s.spec, ask: price(s.spec), currency: String(s.spec.currency), reputation: { completedDeals: 0, disputeRate: 0, domain: null, domainVerified: false } }));

test("the sample market: two sellers qualify, four are rejected, each with a reason a person can check", () => {
  const v = qualify(need, candidates);
  assert.deepEqual(
    v.map((x) => [x.owner, x.status]),
    [
      ["qwen-midprice", "QUALIFIED"],
      ["llama-fast", "QUALIFIED"],
      ["mistral-small-context", "REJECTED"],
      ["llama-cheap-slow", "REJECTED"],
      ["llama-eu", "REJECTED"],
      ["llama-premium", "REJECTED"],
    ],
  );
  const why = Object.fromEntries(v.map((x) => [x.owner, x.status === "REJECTED" ? x.reasons.join("; ") : x.notes[0]]));
  assert.equal(why["mistral-small-context"], "fails maxInputTokens 8000 < 32000");
  assert.equal(why["llama-cheap-slow"], "fails latencySlaMs 2500 > 1000");
  assert.equal(why["llama-eu"], "quotes in EUR, you pay in USD");
  assert.equal(why["llama-premium"], "asks 140, 180% over your ceiling 50 (stretch limit 25%)");
  assert.equal(why["qwen-midprice"], "asks 55, 10% over your ceiling: negotiable, its floor is sealed");
});

test("without qualification, the lowest ask is a seller that fails the need", () => {
  assert.equal(naivePick(candidates)?.owner, "mistral-small-context");
});

test("track record, disputes and verified domains are enforced when the need asks for them", () => {
  const strict = { ...need, minCompletedDeals: 3, maxDisputeRate: 0.05, requireVerifiedDomain: true };
  const one: Candidate = { ...(candidates[5] as Candidate), reputation: { completedDeals: 1, disputeRate: 0.2, domain: null, domainVerified: false } };
  const [v] = qualify(strict, [one]);
  assert.deepEqual(v?.reasons, ["1 completed deals, you require 3", "dispute rate 0.2, above 0.05", "no verified domain"]);
});

test("an ask at or under the ceiling is noted as within it; ties on price go to the longer track record", () => {
  const cheap = (owner: string, deals: number): Candidate => ({ ...(candidates[5] as Candidate), owner, intentId: owner, ask: "50", spec: { ...(candidates[5] as Candidate).spec, unitPriceAtomic: "50" }, reputation: { completedDeals: deals, disputeRate: 0, domain: null, domainVerified: false } });
  const v = qualify(need, [cheap("new", 0), cheap("seasoned", 7)]);
  assert.deepEqual(v.map((x) => x.owner), ["seasoned", "new"]);
  assert.equal(v[0]?.notes[0], "asks 50, within your ceiling");
});

test("a malformed need file names every problem with its JSON path", () => {
  assert.throws(
    () => parseNeed({ name: "", vertical: "api.inference", currency: "USD", ceilingAtomic: 50, stretchPct: 900, requirements: [{ field: "x", op: "~", value: 1 }] }),
    (e: unknown) => e instanceof NeedError && e.problems.join("\n") === "$.name: a non-empty string\n$.ceilingAtomic: an integer string in the currency's smallest unit\n$.stretchPct: a number from 0 to 200\n$.requirements[0]: { \"field\": string, \"op\": \"<=\" | \">=\" | \"==\" | \"includes\", \"value\": number or string }",
  );
});
