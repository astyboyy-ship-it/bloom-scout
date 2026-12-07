import type { ExchangeModules } from "./exchange.ts";
import { naivePick, qualify, type Candidate, type Need, type Verdict } from "./qualify.ts";

/**
 * One Scout Match session on a local Bloom Exchange relay: Exchange's reference sellers publish a small market,
 * the buyer's agent discovers it, Scout Match qualifies every counterparty and picks one, the two agents negotiate
 * in a room inside sealed mandates, both sign, the seller clears, and the receipt is verified offline twice, once
 * with each side's own mandate opening (the two human checks).
 */
export type MarketSeller = { label: string; tags: string[]; spec: Record<string, unknown>; floorAtomic: string };
export type Market = { name: string; sellers: MarketSeller[] };
export type Move = { seq: number; type: string; by: "buyer" | "seller" | "relay"; priceAtomic: string | null; at: string };
type Opening = { mandate: { vertical: string; role: string; currency: string; limitAtomic: string }; salt: string };
type Verification = { valid: boolean; checks: Record<string, string>; revoked: boolean; problems: string[] };

export type SessionResult = {
  need: Need;
  market: string;
  relay: string;
  buyer: string;
  verdicts: Verdict[];
  sellerLabels: Record<string, string>;
  naive: Candidate | null;
  chosen: Verdict | null;
  room: { id: string; status: string; rounds: number; maxRounds: number } | null;
  moves: Move[];
  startedAt: string;
  endedAt: string;
  receipt: { hash: string; payload: Record<string, unknown> } | null;
  openings: { buyer: Opening | null; seller: Opening | null };
  verification: { buyer: Verification | null; seller: Verification | null; transcript: string | null };
  outcome: "CLEARED" | "NO_QUALIFIED_COUNTERPARTY" | "NO_DEAL";
};

export async function runSession(mods: ExchangeModules, relayUrl: string, need: Need, market: Market, log: (s: string) => void): Promise<SessionResult> {
  const { sdk, schemas, sellers } = mods;
  const startedAt = new Date().toISOString();
  const transport = async () => new sdk.RelayTransport({ baseUrl: relayUrl, key: await sdk.AgentKey.generate() });

  // The market: Exchange's own reference sellers (deterministic concessions, clamped to a sealed floor).
  const agents: { label: string; seller: InstanceType<typeof sellers.ReferenceSeller> }[] = [];
  for (const m of market.sellers) {
    const seller = new sellers.ReferenceSeller(await transport(), { vertical: m.spec.vertical, tags: m.tags, spec: m.spec, floorAtomic: m.floorAtomic, ttlSeconds: 3_600 });
    await seller.start();
    agents.push({ label: m.label, seller });
  }
  const sellerLabels = Object.fromEntries(agents.map((a) => [a.seller.relay.key.publicKey as string, a.label]));
  const driveSellers = async () => {
    for (const a of agents) await a.seller.step();
  };

  // 1. Connect the buyer's agent and discover.
  const buyer = await transport();
  await buyer.registerAgent({ displayName: "Bloom Scout Match buyer (demo)", org: "Bloom Scout" });
  const intents = (await buyer.discoverIntents({ vertical: need.vertical, role: "seller", limit: 50 })) as { id: string; owner: string; capabilityTags: string[]; spec: Record<string, unknown> }[];
  const candidates: Candidate[] = await Promise.all(
    intents.map(async (i) => {
      const rep = await buyer.getReputation(i.owner).catch(() => null);
      return { intentId: i.id, owner: i.owner, tags: i.capabilityTags, spec: i.spec, ask: schemas.priceOf(i.spec), currency: String(i.spec.currency), reputation: rep && { completedDeals: rep.completedDeals, disputeRate: rep.disputeRate, domain: rep.domain, domainVerified: rep.domainVerified } };
    }),
  );
  log(`discovered ${candidates.length} open seller intents in ${need.vertical}`);

  // 2. Qualify and match.
  const verdicts = qualify(need, candidates);
  const chosen = verdicts.find((v) => v.status === "QUALIFIED") ?? null;
  const base: SessionResult = { need, market: market.name, relay: relayUrl, buyer: buyer.key.publicKey, verdicts, sellerLabels, naive: naivePick(candidates) ?? null, chosen, room: null, moves: [], startedAt, endedAt: startedAt, receipt: null, openings: { buyer: null, seller: null }, verification: { buyer: null, seller: null, transcript: null }, outcome: "NO_QUALIFIED_COUNTERPARTY" };
  if (!chosen) return { ...base, endedAt: new Date().toISOString() };

  // 3. Enter the room: open 40% under the ask, never above the sealed ceiling.
  const ceiling = BigInt(need.ceilingAtomic);
  const ask = BigInt(chosen.ask);
  const min = (a: bigint, b: bigint) => (a < b ? a : b);
  const mandate = await sdk.commitMandate({ vertical: need.vertical, role: "buyer", currency: need.currency, limitAtomic: need.ceilingAtomic });
  let bid = min((ask * 60n) / 100n, ceiling);
  const { room: opened } = await buyer.openRoom({ intentId: chosen.intentId, terms: schemas.withPrice(chosen.spec, bid.toString()), mandateCommitment: mandate.commitment, maxRounds: need.maxRounds, ttlSeconds: 600 });
  log(`opened room ${opened.id} with ${sellerLabels[chosen.owner] ?? chosen.owner.slice(0, 8)}: bid ${bid}`);

  let lastSellerAsk: bigint | null = null;
  let room = opened;
  for (let i = 0; i < 4 * need.maxRounds + 6 && !["CLEARED", "REJECTED", "EXPIRED"].includes(room.status); i++) {
    await driveSellers();
    room = (await buyer.getRoom(opened.id)).room;
    if (room.status === "ACCEPTED" && !room.signatures.buyer) {
      const { hash } = await buyer.prepareReceipt(room.id);
      await buyer.sendEvent(room.id, { type: "SIGN", signature: await sdk.signReceipt(buyer.key, hash) });
      log(`accepted at ${room.accepted.priceAtomic}; buyer signed`);
    } else if (room.status === "COUNTERED" && room.lastOffer && room.lastOffer.by !== buyer.key.publicKey) {
      const counter = BigInt(room.lastOffer.priceAtomic);
      const held = lastSellerAsk !== null && counter === lastSellerAsk; // the seller did not move: likely its floor
      const lastRound = room.rounds >= room.maxRounds - 1;
      lastSellerAsk = counter;
      if (counter <= ceiling && (held || lastRound || counter - bid <= ask / 50n)) {
        await buyer.sendEvent(room.id, { type: "ACCEPT" });
        log(`seller countered ${counter}${held ? " again (held)" : ""}: accept`);
      } else if (room.rounds < room.maxRounds) {
        bid = min((bid + counter) / 2n, ceiling);
        await buyer.sendEvent(room.id, { type: "COUNTER", terms: schemas.withPrice(chosen.spec, bid.toString()) });
        log(`seller countered ${counter}: counter ${bid}`);
      } else {
        await buyer.sendEvent(room.id, { type: "REJECT" });
        log(`seller countered ${counter}, above the ceiling with no rounds left: walk away`);
      }
    }
  }

  const { room: final, events } = await buyer.getRoom(opened.id);
  const who = (by: string) => (by === buyer.key.publicKey ? "buyer" : by === chosen.owner ? "seller" : "relay");
  const moves: Move[] = events.map((e: { seq: number; type: string; by: string; body: Record<string, unknown>; at: string }) => ({ seq: e.seq, type: e.type, by: who(e.by), priceAtomic: e.body.terms ? schemas.priceOf(e.body.terms) : null, at: e.at }));
  const result: SessionResult = { ...base, room: { id: final.id, status: final.status, rounds: final.rounds, maxRounds: final.maxRounds }, moves, endedAt: new Date().toISOString(), outcome: final.status === "CLEARED" ? "CLEARED" : "NO_DEAL" };
  if (final.status !== "CLEARED" || !final.receiptHash) return result;

  // 4. Verify, offline and twice: each side with only its own mandate opening.
  const payload = await buyer.getReceipt(final.receiptHash);
  const sellerAgent = agents.find((a) => a.seller.relay.key.publicKey === chosen.owner)?.seller as unknown as { openings: Map<string, { opening: Opening }> } | undefined;
  const sellerOpening = sellerAgent?.openings.get(final.id)?.opening ?? null;
  const transcriptProblem = await sdk.verifyTranscript(events);
  return {
    ...result,
    receipt: { hash: final.receiptHash, payload },
    openings: { buyer: mandate.opening, seller: sellerOpening },
    verification: {
      buyer: await sdk.verifyRelayReceipt(payload, [mandate.opening]),
      seller: sellerOpening ? await sdk.verifyRelayReceipt(payload, [sellerOpening]) : null,
      transcript: transcriptProblem,
    },
  };
}
