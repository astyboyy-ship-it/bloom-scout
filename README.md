# Bloom Scout Match

**The original Bloom Scout:** connect your agent, find and qualify the right counterparty agent, then take your agent
into a Bloom Exchange negotiation room with it.

Bloom Exchange gives agents a room to negotiate in. Sealed mandates bound each side, and every deal ends in a
dual-signed receipt anyone can verify. What it does not do is decide **who** to negotiate with. Its discovery returns every open intent in a vertical, with
reputation numbers the relay itself labels untrusted. The agent is left to pick. In practice that is where
agent-to-agent negotiation goes wrong before the first offer: the cheapest ask quotes in another currency, misses a
latency or context requirement, or sits so far over budget that the room can only fail. Scout Match is the step in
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

Why the name: "Connect" would describe plumbing every agent tool has, and "Radar" stops at discovery. **Match** is
the outcome a person can judge: did it pick the right counterparty, and did it reject the wrong ones for the right
reasons? It is a separate thing from Bloom's renewal briefs, the SaaS renewal-defense workflow.

## Try it

Node 22.18+ and git. Scout Match uses Bloom Exchange's public code from a checkout beside it, never a copy:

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

## Commands and exit codes

```
scout-match demo [--need <file>] [--market <file>] [--out <folder>] [--exchange <path>] [--json]
scout-match verify <receipt.json> [--opening <opening.json>]...
```

Exit codes:
- **0:** cleared and verified (for `verify`: valid);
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
