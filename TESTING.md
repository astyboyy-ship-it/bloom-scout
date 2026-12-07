# Testing Bloom Scout Match

About 5 minutes the first time, most of it Bloom Exchange's `npm ci`. Then about 3 seconds a run.

## 1. Set up (once)

You need Node 22.18 or newer, and git.

```sh
git clone https://github.com/astyboyy-ship-it/bloom-exchange
(cd bloom-exchange && npm ci && npm run build:packages)
git clone https://github.com/astyboyy-ship-it/bloom-scout
cd bloom-scout
```

`npm ci` may print an `eslint` deprecation notice, and, on npm 11, an "install scripts not yet covered by
allowScripts" note for `esbuild`. Both are harmless: nothing here runs eslint, and esbuild's prebuilt binary
installs anyway.

## 2. Run it

```sh
node bin/scout-match.mjs demo
```

It should end with `VERIFIED: buyer-side check valid, seller-side check valid, transcript intact` and exit 0. On the
way, you should see:

| Seller | Ask | Expected |
|---|---|---|
| qwen-midprice | 55 USD | QUALIFIED, rank 1 (the match) |
| llama-fast | 60 USD | QUALIFIED, rank 2 |
| mistral-small-context | 25 USD | REJECTED: fails maxInputTokens 8000 < 32000 |
| llama-cheap-slow | 30 USD | REJECTED: fails latencySlaMs 2500 > 1000 |
| llama-eu | 45 EUR | REJECTED: quotes in EUR, you pay in USD |
| llama-premium | 140 USD | REJECTED: 180% over your ceiling |

Then:
- a line saying that the cheapest ask, `mistral-small-context`, is the one a naive agent would have picked, and why
  it fails;
- the room: PROPOSE 33 → COUNTER 45 → COUNTER 39 → COUNTER 45 (the seller held) → ACCEPT → both SIGN → CLEAR at 45.

## 3. Check the outputs yourself

```sh
cat scout-match-out/dual-verification-checklist.md
node bin/scout-match.mjs verify scout-match-out/receipt.json --opening scout-match-out/buyer-opening.json   # exit 0
```

Edit one field of `scout-match-out/receipt.json`, such as the price, and run `verify` again. It exits 1 and names
the broken checks: the hash, both signatures and the ledger proof.

## 4. Try it your way

Copy `fixtures/need-inference.json`, then change the ceiling or a requirement, or add
`"minCompletedDeals": 1`. Run `node bin/scout-match.mjs demo --need my-need.json`. With `minCompletedDeals` at 1,
every seller is rejected, because a fresh local relay has no history. The run ends with `NO MATCH: no counterparty
met the need, so no room was opened and nothing was signed.` and exits 1. The receipt and openings from an earlier
run are removed from `scout-match-out/`, so the folder only ever holds one run.

## What we'd like to hear

1. **Did it pick the counterparty you would have picked,** and do the rejection reasons convince you?
2. **What is missing from qualification** for your real use: delivery evidence, region, compliance, something else?
3. **Would you hand the dual verification checklist to the person who signs off?** What would you add or remove?
4. **Anything confusing in the output,** and any failure whose message did not tell you what to do.

Please include your OS, your Node version, and the output or files.
