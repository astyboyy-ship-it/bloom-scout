import type { SessionResult } from "./session.ts";

/** The three documents a session produces. Deterministic from the session result; no machine paths in any of them. */
const short = (k: string | null | undefined) => (k ? `${k.slice(0, 10)}…` : "-");
const pct = (part: bigint, whole: bigint) => (whole > 0n ? `${Number((part * 1000n) / whole) / 10}%` : "-");
const cell = (s: string) => s.replace(/\|/g, "\\|");

export function matchReport(r: SessionResult): string {
  const label = (owner: string) => r.sellerLabels[owner] ?? short(owner);
  const L = [
    "# Bloom Scout Match: match report",
    "",
    `Need: **${r.need.name}** · ${r.need.vertical} · ceiling ${r.need.ceilingAtomic} ${r.need.currency} (sealed in your mandate) · stretch ${r.need.stretchPct}%`,
    `Requirements: ${r.need.requirements.map((q) => `${q.field} ${q.op} ${q.value}`).join(", ") || "none"}`,
    `Market: ${r.market} · ${r.verdicts.length} open seller intents discovered on the relay`,
    "",
    "| Rank | Seller | Ask | Status | Why |",
    "|---|---|---|---|---|",
    ...r.verdicts.map((v, i) => `| ${v.status === "QUALIFIED" ? i + 1 : "-"} | ${cell(label(v.owner))} | ${v.ask} ${v.currency} | ${v.status} | ${cell((v.status === "QUALIFIED" ? v.notes : v.reasons).join("; "))} |`),
    "",
  ];
  if (r.chosen) L.push(`**Match:** ${label(r.chosen.owner)} (key ${short(r.chosen.owner)}), the lowest qualified ask.`);
  else L.push("**No match:** no counterparty met the need. Nothing was negotiated.");
  if (r.naive) {
    const nv = r.verdicts.find((v) => v.intentId === r.naive?.intentId);
    L.push("", `**Without a qualification step**, an agent taking the lowest ask in the vertical would have opened a room with ${label(r.naive.owner)} at ${r.naive.ask} ${r.naive.currency}${nv?.status === "REJECTED" ? `, which ${nv.reasons.join("; ")}` : ", which also qualifies"}.`);
  }
  return `${L.join("\n")}\n`;
}

export function sessionRecap(r: SessionResult): string {
  const label = (who: string) => (who === "seller" && r.chosen ? `seller (${r.sellerLabels[r.chosen.owner] ?? short(r.chosen.owner)})` : who);
  const t0 = Date.parse(r.startedAt);
  const L = ["# Bloom Scout Match: session recap", "", `Relay: a local Bloom Exchange relay (in-memory) · buyer key ${short(r.buyer)} · outcome **${r.outcome}**`, ""];
  if (!r.room) return `${[...L, "No room was opened: no counterparty qualified."].join("\n")}\n`;
  L.push(`Room ${r.room.id} · ${r.room.rounds} counter round(s) of ${r.room.maxRounds} · final status ${r.room.status}`, "", "| # | Move | By | Price | At |", "|---|---|---|---|---|");
  for (const m of r.moves) L.push(`| ${m.seq} | ${m.type} | ${label(m.by)} | ${m.priceAtomic ?? ""} | +${((Date.parse(m.at) - t0) / 1000).toFixed(2)} s |`);
  if (r.outcome === "CLEARED" && r.chosen && r.receipt) {
    const price = BigInt((r.receipt.payload.receipt as { priceAtomic: string }).priceAtomic);
    const ask = BigInt(r.chosen.ask);
    const ceiling = BigInt(r.need.ceilingAtomic);
    L.push("", `Cleared at **${price} ${r.need.currency}**: ${ask - price} under the seller's ask of ${ask} (${pct(ask - price, ask)}), ${ceiling - price} under your ceiling of ${ceiling}.`);
    if (r.openings.seller) {
      const above = price - BigInt(r.openings.seller.mandate.limitAtomic);
      L.push("", `The seller's sealed floor was ${r.openings.seller.mandate.limitAtomic}, so it settled ${above === 0n ? "exactly at its floor" : `${above} above it`}. You can see the floor only because both agents ran on this machine; in real use it stays sealed.`);
    }
    L.push("", `Receipt ${r.receipt.hash}: signed by both agents, cleared by the relay, appended to its ledger.`);
  } else if (r.outcome === "NO_DEAL") L.push("", "No deal: the room ended without both sides agreeing inside their mandates. Nothing was signed.");
  return `${L.join("\n")}\n`;
}

export function dualChecklist(r: SessionResult, files: { receipt: string; buyerOpening: string; sellerOpening: string }): string {
  if (!r.receipt || !r.chosen) return "# Dual human verification checklist\n\nNothing cleared, so there is nothing to verify.\n";
  const rc = r.receipt.payload.receipt as { priceAtomic: string; currency: string; terms: Record<string, unknown>; buyer: { pubkey: string }; seller: { pubkey: string } };
  const kit = (v: { checks: Record<string, string> } | null, k: string) => (v ? (v.checks[k] === "pass" ? "kit: pass" : `kit: ${v.checks[k]}`) : "kit: not run");
  const side = (who: "buyer" | "seller", v: SessionResult["verification"]["buyer"], opening: string) => [
    `## ${who === "buyer" ? "A. The buyer's human" : "B. The seller's human"}`,
    "",
    `Each item is for a person to tick after checking it. The kit's own result is in brackets: a check you can repeat, not a substitute for yours.`,
    "",
    `- [ ] The counterparty is who you expect: ${who === "buyer" ? `seller key ${short(rc.seller.pubkey)} (${r.sellerLabels[r.chosen?.owner ?? ""] ?? "the match"})` : `buyer key ${short(rc.buyer.pubkey)}`}. (${kit(v, who === "buyer" ? "sellerSignature" : "buyerSignature")})`,
    `- [ ] Your own signature is on it: ${who} key ${short(who === "buyer" ? rc.buyer.pubkey : rc.seller.pubkey)}. (${kit(v, who === "buyer" ? "buyerSignature" : "sellerSignature")})`,
    `- [ ] The terms are the ones agreed: ${Object.entries(rc.terms).filter(([k]) => k !== "vertical").map(([k, x]) => `${k} ${x}`).join(", ")}.`,
    `- [ ] The price is inside your own mandate: ${rc.priceAtomic} ${rc.currency} against your sealed ${who === "buyer" ? "ceiling" : "floor"}. (${kit(v, "mandateBounds")})`,
    `- [ ] The receipt is the one both sides signed: hash ${r.receipt?.hash.slice(0, 16)}… (${kit(v, "canonicalHash")}), and it is in the relay's ledger (${kit(v, "ledgerInclusion")}).`,
    `- [ ] Re-run the check yourself, offline: \`node bin/scout-match.mjs verify ${files.receipt} --opening ${opening}\` (exit 0 means every check passed).`,
    "",
  ];
  return [
    "# Dual human verification checklist",
    "",
    "Two people sign off on one deal: one for each agent. Each checks the same receipt with only their own side's sealed mandate,",
    "so neither has to trust the other, the relay, or Bloom.",
    "",
    ...side("buyer", r.verification.buyer, files.buyerOpening),
    ...side("seller", r.verification.seller, files.sellerOpening),
    `Transcript: ${r.verification.transcript ? `PROBLEM: ${r.verification.transcript}` : "every move's hash chain and request signature re-checked (kit: pass)"}.`,
    "",
    r.chosen.tags.includes("reference-liquidity") ? "Demo caveat: the seller is Exchange reference liquidity, a mock agent. The deal is real cryptographically and delivers nothing." : "",
  ].join("\n");
}
