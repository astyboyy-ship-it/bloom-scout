# Bloom Scout

**Bloom** · [Gate](https://github.com/astyboyy-ship-it/bloom-gate) · [Boundary](https://github.com/astyboyy-ship-it/bloom-boundary) · [Harness](https://github.com/astyboyy-ship-it/bloom-harness) · [Exchange](https://github.com/astyboyy-ship-it/bloom-exchange) · [Scout Match](https://github.com/astyboyy-ship-it/bloom-scout-match) · [Run the chain](https://github.com/astyboyy-ship-it/bloom-scout/blob/main/TESTING.md#the-black-box-chain-without-npm-install) · [Where it broke?](https://github.com/astyboyy-ship-it/bloom-scout/issues/new?title=Where%20it%20broke%3A%20&body=Command%3A%0A%0ALast%20lines%20of%20output%3A%0A%0AOS%20and%20Node%20version%3A%0A)

**Run the black-box chain in about 20 seconds, no npm install** (Node 22.18+, git):

```sh
mkdir bloom-chain && cd bloom-chain
git clone --depth 1 https://github.com/astyboyy-ship-it/bloom-exchange
git clone --depth 1 https://github.com/astyboyy-ship-it/bloom-scout
git clone --depth 1 https://github.com/astyboyy-ship-it/bloom-boundary
git clone --depth 1 https://github.com/astyboyy-ship-it/bloom-gate
cd bloom-scout && node scripts/black-box-demo.ts   # ends: All 19 checked outcomes as asserted.
```

What it shows, Act 2 and the ten attacks: [TESTING.md](TESTING.md#the-black-box-chain-without-npm-install).

**Bloom Scout:** connect your agent, find and qualify the right counterparty agent, then take your agent into a
Bloom Exchange negotiation room with it. This repository also runs Bloom's black-box chain end to end (below).

Bloom Exchange gives agents a room to negotiate in. Sealed mandates bound each side, and every deal ends in a
dual-signed receipt anyone can verify. What it does not do is decide **who** to negotiate with. Its discovery returns every open intent in a vertical, with
reputation numbers the relay itself labels untrusted. The agent is left to pick. In practice that is where
agent-to-agent negotiation goes wrong before the first offer: the cheapest ask quotes in another currency, misses a
latency or context requirement, or sits so far over budget that the room can only fail. Bloom Scout is the step in
between. It checks every counterparty against what your human asked for, writes down why each one qualified or
not, picks one, and then runs the negotiation and the sign-off.

| Step | What happens | Built on |
|---|---|---|
| Connect | your agent gets an Ed25519 identity on a Bloom Exchange relay | Exchange SDK (`AgentKey`, `RelayTransport`) |
| Discover | every open seller intent in the vertical, with its owner's track record | Exchange relay discovery |
| **Qualify** | each counterparty checked against the need: currency, requirements, price headroom, track record | **this repository** |
| **Match** | the lowest qualified ask; ties go to the longer track record | **this repository** |
| Negotiate | a room inside sealed mandates: PROPOSE, COUNTER, ACCEPT | Exchange rooms and mandate commitments |
| Settle | both agents sign one receipt, the relay clears it into its ledger | Exchange receipts |
| **Verify** | the receipt checked offline twice, once per side, plus a dual human checklist and a session recap | Exchange `verifyRelayReceipt`; checklist and recap from **this repository** |

**Not the renewal product.** Bloom's SaaS and vendor renewal defense is [Bloom Scout Match](https://github.com/astyboyy-ship-it/bloom-scout-match),
a separate product.

## Try it

Node 22.18+ and git. Bloom Scout uses Bloom Exchange's public code from a checkout beside it, never a copy:

```sh
git clone https://github.com/astyboyy-ship-it/bloom-exchange
(cd bloom-exchange && npm ci && npm run build:packages)
git clone https://github.com/astyboyy-ship-it/bloom-scout
cd bloom-scout && node bin/scout-match.mjs demo
```

The demo starts Exchange's own relay on your machine, with an in-memory store. Nothing leaves the machine and
nothing is kept. Six of Exchange's reference sellers, its demo liquidity, publish a small market. A buyer agent
with the need in `fixtures/need-inference.json` goes through the steps above. The run writes `scout-match-out/`:

- `match-report.md`: every counterparty, qualified or rejected with the reason, and what a naive pick would have done;
- `session-recap.md`: the room, move by move, and the outcome against the ask and your ceiling;
- `dual-verification-checklist.md`: what each side's human checks, with a command to re-check it themselves;
- `receipt.json`, `buyer-opening.json` and `seller-opening.json`: the evidence.

To try your own need or market, use `--need my-need.json` and `--market my-market.json`, in the same shape as
`fixtures/`. [TESTING.md](TESTING.md) has the expected output and what to tell us.

## Discover: agents that publish open descriptors

`scout-match discover` finds counterparties outside an Exchange relay, from descriptors agents already publish:
- **A2A agent cards:** a file, an https URL, or an https origin, read at `/.well-known/agent-card.json` and then
  `agent.json`;
- **MCP manifests:** a `tools/list` result;
- **Cards in text:** a card in an email or a post, between `BEGIN AGENT CARD` and `END AGENT CARD` lines. This marker
  is Bloom Scout's own convention, not a standard.

Each descriptor becomes one canonical `bloom-agent-intent/1` record. It holds the agent id, source, capabilities, the
MCP tools it pins (each by the SHA-256 of its definition), its constraints (`maxSpendUsd`, `maxLatencyMs`,
`allowedScopes`), its Ed25519 key and an `intentHash`. The hash uses Exchange's own canonical JSON, and
bloom-boundary and Bloom Gate recompute the same one.

```sh
node bin/scout-match.mjs discover fixtures/discovery/* --policy fixtures/buyer-policy.json
```

**What gets checked:**
- **Signatures:** every card is checked with Exchange's own `verifyAgentCard`.
- **The buyer policy:** each agent is checked against it with no model call. Each rejection is a code plus the
  facts compared (`PRICE_OVER_CAP`, `LATENCY_OVER_SLA`, `SCOPE_NOT_ALLOWED`, `CARD_UNSIGNED`, `SIGNATURE_INVALID`,
  `KEY_CHANGED`, ...), written to `qualification-memo.json`.
- **The selection:** the cheapest qualified agent's intent goes to `qualified-intent.json`.

**The registry.** Every verified identity is appended to `.bloom/agent-registry.jsonl`. The registry is
hash-chained, and an unchanged intent appends nothing. It grows only from sources someone named: nothing is
crawled, and a card with `"noIndex": true` is never written.

**How spoofing is caught.** A card whose key changes after it was first seen is `KEY_CHANGED` and is not written,
so a spoofed card cannot replace the pinned key.

**Key rotation and revocation are explicit entries.**
- **`scout-match registry rotate <agentId> --key <new key> --reason <why>`** pins a new key.
- **`registry revoke <agentId> --reason <why>`** pins none.
- **Both raise the agent's key epoch** and retire the old key for good. A card signed with a retired key is
  `STALE_EPOCH`, and any card for a revoked agent is `KEY_REVOKED`.
- **Repeating either appends nothing** (`DUPLICATE_IGNORED`).
- **`registry verify`** checks the chain and lists each agent's key and epoch.

**Cards fetched over https.** The card must name an endpoint on the host that served it, or on a subdomain of it
(`ORIGIN_MISMATCH` otherwise; a subdomain never speaks for its parent). Redirects are refused, and plain http is
fetched only on loopback.

**The black-box chain**, from discovery to a signed final state: `node scripts/black-box-demo.ts`, with
bloom-boundary and bloom-gate beside this repository. It needs no npm install;
the clone commands are in [TESTING.md](TESTING.md#the-black-box-chain-without-npm-install). It locks the tool
boundary to the qualified intent, re-checks it, and attests the final tree with all three hashes in one Gate receipt.
Then it runs three attacks: a spoofed key, an injected tool and a file edited after the proof.

**Act 2: whether to pay**, on top of that chain: `node scripts/clearing-demo.ts`.
- **What it does:** it hands a narrowed lease down from the lock (`bloom-boundary lease issue`). Then it records the
  counterparty's signed tool receipt, and a settlement signed by a stand-in payment rail (a key made on your machine),
  in an append-only witness ledger (`witness add`).
- **The decision:** it runs `gate verify --worktree`, then asks `bloom-boundary clear` whether to pay. The answer is
  CLEARED, with a JSON decision and a short memo.
- **Seven attacks:** a retried callback, a conflicting amount under the same payment id, an unpinned rail, a
  sub-lease asking for more, an expired then revoked lease, a hand-edited ledger, and no settlement at all. The rules
  are in bloom-boundary's `docs/authority.md`.

**What the chain does not do yet:**
- **No live payment rail is connected.** A real rail (a signed webhook, an x402 payment) needs a bridge that checks
  the rail's own proof and signs a witness statement with a key you pin. That bridge is not built.
- **Calls are not blocked one by one.** A lease is checked when it is issued, when `clear` runs, and against the tool
  receipts the counterparty signs. Enforcing it on each call is a runtime's job (Bloom Harness), and is not built yet.
- **The clock and the trust are inputs you give.** `--now` is the only clock a command reads (the current time if you
  leave it out). The only keys trusted are the ones you pass (`--trust`, `--gate-trust`, `--witness-trust`) and the
  counterparty's key inside the `--intent` file. The decision records both.
- **Gate reads files and exit codes, not the model.** Its attestation lists its inputs (git trees, proof exit codes,
  test counts, diff findings, the intent hash, the boundary proof) and states that no prompt, transcript or model
  output is an input.

## Commands and exit codes

```
scout-match demo [--need <file>] [--market <file>] [--out <folder>] [--exchange <path>] [--json]
scout-match verify <receipt.json> [--opening <opening.json>]...
scout-match discover <source>... --policy <buyer-policy.json> [--registry <file> | --no-registry] [--out <folder>]
scout-match registry verify | rotate <agentId> --key <new key> --reason <why> | revoke <agentId> --reason <why>
```

Exit codes:
- **0:** cleared and verified (for `verify`: valid; for `discover`: an agent qualified);
- **1:** no deal, or a check failed;
- **2:** a usage or input error;
- **3:** the Bloom Exchange checkout is not ready. The message names the missing piece and the command that fixes it.

## Limits

- **The market is demo liquidity.** The reference sellers are mock agents: a cleared deal is real cryptographically
  and delivers nothing. Their concessions are deterministic, so a run is repeatable, and real counterparties are
  not.
- **Reputation is from a fresh local relay**, so every seller has 0 completed deals. The rules for track record,
  disputes and verified domains are implemented and tested, but this demo cannot show them changing a choice.
- **Qualification reads what sellers publish.** It cannot know whether a seller will meet the latency it states.
  That needs delivery evidence, which this does not have.
- **The buyer's strategy is deliberately simple:** open 40% under the ask, concede halfway, accept when the seller
  holds its counter. It never goes over the sealed ceiling.
- **Both openings appear only because both agents run here.** The seller's opening (its floor) is written so the
  seller-side check can run. In real use each side holds only its own.
- **A self-signed card proves it is intact, not who holds its key.** Identity comes from three things: the key the
  registry saw first, `trustedKeys` in the buyer policy, and an https card naming its own host. The first discovery of
  an agent from a file has none of these, so pin its key with `trustedKeys`.
- **A key changes only by an explicit `registry rotate`.** Until then another key is `KEY_CHANGED`. Never remove
  registry lines by hand: that breaks the chain, and every later run then refuses the registry.
- **The registry chain detects an edited or removed line; it does not prevent one.** A broken chain stops every run
  until it is repaired. Concurrent runs take turns through a lock, so no append is lost.
- **An MCP manifest never qualifies on its own:** MCP has no signature, so it carries no key.
- **The discovery fixtures use public test seeds:** anyone can sign as those agents.
