# Testing Bloom Scout Match

About 5 minutes the first time, most of it Bloom Exchange's `npm ci`. Then about 3 seconds a run. The black-box
chain alone needs no `npm ci`: start with the next section.

## The black-box chain, without npm install

Node 22.18 or newer, and git. Until `feat/black-box-chain` is merged, clone that branch of three repositories side
by side with Bloom Exchange's `main`, of which only the SDK source is read:

```sh
mkdir bloom-chain && cd bloom-chain
git clone --depth 1 https://github.com/astyboyy-ship-it/bloom-exchange
git clone --depth 1 -b feat/black-box-chain https://github.com/astyboyy-ship-it/bloom-scout
git clone --depth 1 -b feat/black-box-chain https://github.com/astyboyy-ship-it/bloom-boundary-kit
git clone --depth 1 -b feat/black-box-chain https://github.com/astyboyy-ship-it/bloom-gate
cd bloom-scout
node scripts/black-box-demo.ts
node scripts/clearing-demo.ts
```

- **Act 1** should end with `All 19 checked outcomes as asserted.` and exit 0.
- **Act 2** runs Act 1 again, then should end with `All 18 checked outcomes as asserted.` and exit 0. What each act
  shows is in step 5 below.
- **Each demo works in a new folder in your temp directory** and removes it at the end, so the clones stay clean
  (`git status`). `--keep` keeps the folder and prints its path last; `--commands` prints every command in full.
- **Checkouts somewhere else:** set `BLOOM_EXCHANGE_DIR`, `BLOOM_BOUNDARY_DIR` and `BLOOM_GATE_DIR`.
- **A missing clone or another branch** stops a demo with exit 3. It names the file it looked for and prints the one
  command that fixes it.

**Break it yourself.** Keep a run, then change things by hand (bash; on Windows, Git Bash):

```sh
node scripts/clearing-demo.ts --keep          # the last line is: Kept: <folder>
KIT="$PWD/../bloom-boundary-kit"; GATE="$PWD/../bloom-gate"
cd "<folder>/work"
PUB=$(node -p "require('crypto').createPublicKey(require('fs').readFileSync('proof/op.pem')).export({format:'jwk'}).x")
node "$GATE/bin/gate.js" verify proof/attestation.json --trust "$PUB" --intent proof/discovery/qualified-intent.json --boundary proof/recheck/boundary-proof.json --worktree
echo "// edited after the proof" >> src/budget.js
node "$GATE/bin/gate.js" verify proof/attestation.json --trust "$PUB" --intent proof/discovery/qualified-intent.json --boundary proof/recheck/boundary-proof.json --worktree
node "$KIT/bin/boundary.mjs" ledger verify proof/ledger.jsonl
```

- **The first `gate verify`** prints `result: VALID, PROVEN` (exit 0). `PUB` is the operator key the demo signed with.
- **The second, after the edit,** prints `STALE_PROOF` (exit 1).
- **`ledger verify`** prints `VALID`. Now change `"amount_usd":0.05` to `0.01` in `proof/ledger.jsonl` with any
  editor and run it again: `CHAIN_BROKEN`, exit 1.
- **When you are done,** delete the folder.

**The test suites** need nothing more. Run `npm test` in each clone:

| Clone | Expected without npm install |
|---|---|
| bloom-boundary-kit | 71 tests: 67 pass, 4 skip. They need Bloom Exchange's renewal-brief engine, which its `main` does not carry. |
| bloom-gate | 185 tests: 178 pass, 7 todo |
| bloom-scout | 24 tests: 22 pass, 2 skip. They need Exchange's relay, set up as in step 1. |

The suites leave their throwaway folders in your temp directory, not in the clones.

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

## 5. Discover from open descriptors

`discover` needs only the bloom-exchange clone, not `npm ci`.

```sh
node bin/scout-match.mjs discover fixtures/discovery/* --policy fixtures/buyer-policy.json   # exit 0
```

| Agent | Source | Expected |
|---|---|---|
| qwen-midprice | signed A2A card | QUALIFIED #1, $0.06, 800 ms |
| phi-mini | signed card inside an email | QUALIFIED #2 |
| llama-fast | signed A2A card | QUALIFIED #3 |
| tools | MCP tools/list manifest | REJECTED: KEY_MISSING |
| llama-cheap-slow | signed A2A card | REJECTED: LATENCY_OVER_SLA 2500 > 1000 ms |
| llama-premium | signed A2A card | REJECTED: PRICE_OVER_CAP $0.40 > $0.10 |
| mistral-wide | signed A2A card | REJECTED: SCOPE_NOT_ALLOWED payments:write |
| open-agent | plain A2A card | REJECTED: CARD_UNSIGNED; CONSTRAINT_UNSTATED |

**Outputs:**
- **Files:** it writes `scout-match-discovery/qualification-memo.json` and `qualified-intent.json`.
- **Registry:** it adds 6 lines to `.bloom/agent-registry.jsonl`; run it again and it adds none.
- **Tamper check:** edit one line of the registry by hand and the next run stops with exit 2, naming the line.

**The whole black-box chain**, set up as in [the first section](#the-black-box-chain-without-npm-install):
`node scripts/black-box-demo.ts` discovers these cards, locks the tool boundary to the qualified intent, re-checks
it and attests the final tree. Then three attacks are caught: a spoofed key, an injected tool and a file edited after
the proof. It should end with `All 19 checked outcomes as asserted.` and exit 0.

**Act 2, whether to pay:** `node scripts/clearing-demo.ts` runs Act 1 first, then:
- a lease, the witnesses and `gate verify`, ending in `CLEARING CLEARED`;
- seven attacks, each caught: DUPLICATE_IGNORED, IDEMPOTENCY_CONFLICT, WITNESS_UNTRUSTED, SCOPE_ESCALATION,
  LEASE_EXPIRED then STALE_EPOCH, CHAIN_BROKEN, and WITNESS_MISSING.

It should end with `All 18 checked outcomes as asserted.` and exit 0.

## 6. Rotate or revoke a key

After the discovery in step 5:
1. **Rotate:** `node bin/scout-match.mjs registry rotate qwen-midprice.sellers.example --key <a new Ed25519 public
   key> --reason "test"`. The qwen card is then `STALE_EPOCH`, because its key was retired.
2. **Revoke:** `registry revoke qwen-midprice.sellers.example --reason "test"`. Every qwen card is then
   `KEY_REVOKED`.
3. **Inspect:** `registry verify` lists each agent's key and epoch.
4. **Start over:** delete the `.bloom` folder. The next discovery pins every key afresh, and step 5's table holds
   again.

## What we'd like to hear

1. **Did it pick the counterparty you would have picked,** and do the rejection reasons convince you?
2. **What is missing from qualification** for your real use: delivery evidence, region, compliance, something else?
3. **Would you hand the dual verification checklist to the person who signs off?** What would you add or remove?
4. **Anything confusing in the output,** and any failure whose message did not tell you what to do.

Please include your OS, your Node version, and the output or files.
