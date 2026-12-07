/**
 * Qualification: the step between "discover" and "negotiate" that Bloom Exchange leaves to the agent. Discovery
 * returns every open intent in a vertical, with relay-reported reputation the relay itself calls untrusted. This
 * decides, deterministically and with a stated reason for every counterparty, which ones are worth a room.
 */

export type Requirement = { field: string; op: "<=" | ">=" | "==" | "includes"; value: number | string };

/** What the buyer's agent is trying to buy, and the limits its human set. */
export type Need = {
  name: string;
  vertical: string;
  currency: string;
  /** The buyer's mandate limit, in the currency's smallest unit. Sealed in the room; never sent in the clear. */
  ceilingAtomic: string;
  /** How far above the ceiling an ask may be and still be worth negotiating (sellers' floors are sealed). */
  stretchPct: number;
  requirements: Requirement[];
  minCompletedDeals: number;
  maxDisputeRate: number;
  requireVerifiedDomain: boolean;
  maxRounds: number;
};

export type Reputation = { completedDeals: number; disputeRate: number; domain: string | null; domainVerified: boolean };
export type Candidate = { intentId: string; owner: string; tags: string[]; spec: Record<string, unknown>; ask: string; currency: string; reputation: Reputation | null };
export type Verdict = Candidate & { status: "QUALIFIED" | "REJECTED"; reasons: string[]; notes: string[]; overCeilingPct: number };

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const ATOMIC = /^(0|[1-9][0-9]{0,30})$/;

/** Every problem with its JSON path, so a hand-edited need file fails loudly instead of matching nothing. */
export function parseNeed(v: unknown): Need {
  const p: string[] = [];
  if (!isObj(v)) throw new NeedError(["$: expected a JSON object"]);
  const str = (k: string) => (typeof v[k] === "string" && (v[k] as string).trim() ? (v[k] as string) : (p.push(`$.${k}: a non-empty string`), ""));
  const num = (k: string, min: number, max: number, dflt: number) => {
    if (v[k] === undefined) return dflt;
    if (typeof v[k] !== "number" || !Number.isFinite(v[k]) || (v[k] as number) < min || (v[k] as number) > max) p.push(`$.${k}: a number from ${min} to ${max}`);
    return v[k] as number;
  };
  const need: Need = {
    name: str("name"),
    vertical: str("vertical"),
    currency: str("currency"),
    ceilingAtomic: ATOMIC.test(String(v.ceilingAtomic)) && typeof v.ceilingAtomic === "string" ? v.ceilingAtomic : (p.push("$.ceilingAtomic: an integer string in the currency's smallest unit"), "0"),
    stretchPct: num("stretchPct", 0, 200, 25),
    requirements: [],
    minCompletedDeals: num("minCompletedDeals", 0, 1e9, 0),
    maxDisputeRate: num("maxDisputeRate", 0, 1, 1),
    requireVerifiedDomain: v.requireVerifiedDomain === true,
    maxRounds: num("maxRounds", 1, 10, 4),
  };
  if (v.requireVerifiedDomain !== undefined && typeof v.requireVerifiedDomain !== "boolean") p.push("$.requireVerifiedDomain: true or false");
  const reqs = v.requirements ?? [];
  if (!Array.isArray(reqs)) p.push("$.requirements: a list");
  else
    reqs.forEach((r, i) => {
      if (!isObj(r) || typeof r.field !== "string" || !["<=", ">=", "==", "includes"].includes(r.op as string) || (typeof r.value !== "number" && typeof r.value !== "string"))
        return p.push(`$.requirements[${i}]: { "field": string, "op": "<=" | ">=" | "==" | "includes", "value": number or string }`);
      need.requirements.push({ field: r.field, op: r.op as Requirement["op"], value: r.value as number | string });
    });
  if (p.length) throw new NeedError(p);
  return need;
}

export class NeedError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`the need file has ${problems.length} problem${problems.length > 1 ? "s" : ""}`);
    this.problems = problems;
  }
}

function meets(spec: Record<string, unknown>, r: Requirement): { ok: boolean; why: string } {
  const have = spec[r.field];
  if (have === undefined) return { ok: false, why: `${r.field} is not stated` };
  if (r.op === "includes") return { ok: String(have).toLowerCase().includes(String(r.value).toLowerCase()), why: `${r.field} ${JSON.stringify(have)} ${String(have).toLowerCase().includes(String(r.value).toLowerCase()) ? "includes" : "does not include"} ${JSON.stringify(r.value)}` };
  if (r.op === "==") return { ok: have === r.value, why: `${r.field} ${JSON.stringify(have)} ${have === r.value ? "==" : "≠"} ${JSON.stringify(r.value)}` };
  const a = Number(have);
  const b = Number(r.value);
  const ok = r.op === "<=" ? a <= b : a >= b;
  return { ok, why: `${r.field} ${a} ${ok ? r.op : r.op === "<=" ? ">" : "<"} ${b}` };
}

/**
 * Qualifies every candidate. A candidate is REJECTED for the first hard misfit (another vertical's currency, a
 * failed requirement, an ask too far over the ceiling, too little track record); QUALIFIED ones are ranked by
 * lowest ask, then most completed deals. Reasons say why in words a person can check against the spec.
 */
export function qualify(need: Need, candidates: Candidate[]): Verdict[] {
  const ceiling = BigInt(need.ceilingAtomic);
  const out = candidates.map((c): Verdict => {
    const reasons: string[] = [];
    const notes: string[] = [];
    const ask = BigInt(c.ask);
    const overCeilingPct = ceiling > 0n ? Number(((ask - ceiling) * 1000n) / ceiling) / 10 : 0;
    if (c.currency !== need.currency) reasons.push(`quotes in ${c.currency}, you pay in ${need.currency}`);
    for (const r of need.requirements) {
      const m = meets(c.spec, r);
      if (!m.ok) reasons.push(`fails ${m.why}`);
    }
    if (c.currency === need.currency && overCeilingPct > need.stretchPct) reasons.push(`asks ${c.ask}, ${overCeilingPct}% over your ceiling ${need.ceilingAtomic} (stretch limit ${need.stretchPct}%)`);
    const rep = c.reputation;
    if ((rep?.completedDeals ?? 0) < need.minCompletedDeals) reasons.push(`${rep?.completedDeals ?? 0} completed deals, you require ${need.minCompletedDeals}`);
    if ((rep?.disputeRate ?? 0) > need.maxDisputeRate) reasons.push(`dispute rate ${rep?.disputeRate}, above ${need.maxDisputeRate}`);
    if (need.requireVerifiedDomain && !rep?.domainVerified) reasons.push("no verified domain");
    if (!reasons.length) {
      notes.push(ask <= ceiling ? `asks ${c.ask}, within your ceiling` : `asks ${c.ask}, ${overCeilingPct}% over your ceiling: negotiable, its floor is sealed`);
      for (const r of need.requirements) notes.push(`meets ${meets(c.spec, r).why}`);
    }
    if (c.tags.includes("reference-liquidity")) notes.push("reference liquidity: a demo agent that delivers nothing");
    return { ...c, status: reasons.length ? "REJECTED" : "QUALIFIED", reasons, notes, overCeilingPct };
  });
  const rank = (a: Verdict, b: Verdict) => (a.status !== b.status ? (a.status === "QUALIFIED" ? -1 : 1) : BigInt(a.ask) < BigInt(b.ask) ? -1 : BigInt(a.ask) > BigInt(b.ask) ? 1 : (b.reputation?.completedDeals ?? 0) - (a.reputation?.completedDeals ?? 0));
  return out.sort(rank);
}

/** What an agent with no qualification step tends to do: take the lowest ask in the vertical. */
export const naivePick = (candidates: Candidate[]): Candidate | undefined => [...candidates].sort((a, b) => (BigInt(a.ask) < BigInt(b.ask) ? -1 : 1))[0];
