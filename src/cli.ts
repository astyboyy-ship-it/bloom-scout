import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_REGISTRY, discoverMain, InputError } from "./discover-cmd.ts";
import { EnvError, loadExchange, locateExchange, preflight, startRelay } from "./exchange.ts";
import { NeedError, parseNeed } from "./qualify.ts";
import { PolicyError } from "./qualify-intent.ts";
import { RegistryError } from "./registry.ts";
import { RegistryUsage, registryMain } from "./registry-cmd.ts";
import { dualChecklist, matchReport, sessionRecap } from "./report.ts";
import { runSession, type Market } from "./session.ts";

export const USAGE = `Bloom Scout Match: find, qualify and match the right counterparty agent, then take your agent into a
Bloom Exchange negotiation room with it.

Usage:
  scout-match demo [--need <need.json>] [--market <market.json>] [--out <folder>] [--exchange <path>] [--json]
  scout-match verify <receipt.json> [--opening <opening.json>]... [--exchange <path>]
  scout-match discover <source>... --policy <buyer-policy.json> [--registry <file> | --no-registry] [--out <folder>]
                       [--now <ISO time>] [--exchange <path>] [--json]
  scout-match registry verify | rotate <agentId> --key <new key> --reason <why> | revoke <agentId> --reason <why>
                       [--registry <file>] [--now <ISO time>] [--exchange <path>]

demo    Starts Bloom Exchange's own relay on this machine (in-memory, nothing leaves it), lets Exchange's reference
        sellers publish a small market, qualifies every seller against your need, negotiates with the match inside
        sealed mandates, settles a dual-signed receipt and verifies it offline once per side. Writes match-report.md,
        session-recap.md, dual-verification-checklist.md, receipt.json and both mandate openings to --out
        (default ./scout-match-out, a new or empty folder, or one this command wrote).
verify  Re-checks a receipt offline: canonical hash, both signatures, ledger inclusion, and for each --opening, that
        the cleared price sits inside that party's sealed mandate.
discover  Reads the sources named and nothing else: A2A agent cards (a file, an https URL, or an https origin, resolved
        at /.well-known/agent-card.json, then agent.json), MCP tools/list manifests, and cards carried in text between
        BEGIN/END AGENT CARD lines. Checks every card's signature with Exchange's own verifier, qualifies each agent
        against the buyer policy with reason codes, indexes each verified identity in the registry (default
        .bloom/agent-registry.jsonl, append-only and hash-chained), and writes qualification-memo.json and
        qualified-intent.json to --out (default ./scout-match-discovery). No model call: the same inputs give the same memo.
registry  Checks the registry's chain (verify), or changes an agent's pinned key by an explicit entry: rotate pins a new
        key, revoke pins none. Both raise the agent's key epoch and retire the old key for good: a card signed with a
        retired key is STALE_EPOCH, any card for a revoked agent KEY_REVOKED. Rotating to the pinned key, or revoking a
        revoked agent, appends nothing (DUPLICATE_IGNORED).

Needs a bloom-exchange checkout (main) beside this repository with its dependencies installed and packages built:
  git clone https://github.com/astyboyy-ship-it/bloom-exchange && (cd bloom-exchange && npm ci && npm run build:packages)
discover needs only the clone (its SDK's source files), not npm ci.

Exit codes: 0 cleared and verified (verify: valid; discover: an agent qualified), 1 no deal, no match or a check
failed, 2 usage or input error, 3 the Bloom Exchange checkout is not ready (the message says which command fixes it).
`;

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MARKER = ".scout-match-out";
export type Io = { stdout: (s: string) => void; stderr: (s: string) => void; cwd: string; env: NodeJS.ProcessEnv };
class UsageError extends Error {}

function parse(argv: string[]) {
  const flags = new Map<string, string[]>();
  const pos: string[] = [];
  let json = false;
  let noRegistry = false;
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i] as string;
    if (t === "--json") json = true;
    else if (t === "--no-registry") noRegistry = true;
    else if (["--need", "--market", "--out", "--exchange", "--opening", "--policy", "--registry", "--now", "--key", "--reason"].includes(t)) {
      const v = argv[++i];
      // A key may begin with "--" (one Ed25519 key in about 4,096); only a word that reads like an option ends a flag.
      if (v === undefined || /^--(?:[a-z][a-z-]*)?$/.test(v)) throw new UsageError(`${t} needs a value`);
      flags.set(t, [...(flags.get(t) ?? []), v]);
    } else if (t.startsWith("--")) throw new UsageError(`unknown option ${t}`);
    else pos.push(t);
  }
  return { flags, pos, json, noRegistry, one: (k: string) => flags.get(k)?.at(-1) };
}

function readJson(file: string, what: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    throw new UsageError(`${what} is not a readable JSON file: ${file}`);
  }
}

export async function main(argv: string[], io: Io): Promise<number> {
  const [cmd = "", ...rest] = argv;
  try {
    if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") return io.stdout(USAGE), 0;
    const a = parse(rest);
    const ex = locateExchange(a.one("--exchange"), io.env);
    if (cmd === "registry") {
      const [sub = "", agentId = null] = a.pos;
      return await registryMain({ sub, agentId, key: a.one("--key") ?? null, reason: a.one("--reason") ?? null, registry: a.one("--registry") ?? DEFAULT_REGISTRY, now: a.one("--now") ?? null, exchange: ex }, io);
    }
    if (cmd === "discover") {
      const policy = a.one("--policy");
      if (!policy) throw new UsageError("discover needs --policy <buyer-policy.json>");
      if (a.noRegistry && a.one("--registry")) throw new UsageError("--registry and --no-registry cannot both be given");
      const registry = a.noRegistry ? null : (a.one("--registry") ?? DEFAULT_REGISTRY);
      return await discoverMain({ sources: a.pos, policy, registry, out: a.one("--out") ?? "scout-match-discovery", now: a.one("--now") ?? null, json: a.json, exchange: ex }, io);
    }
    preflight(ex);
    const mods = await loadExchange(ex);
    if (cmd === "verify") {
      if (a.pos.length !== 1) throw new UsageError("verify needs one receipt file: scout-match verify <receipt.json> [--opening <file>]...");
      const payload = readJson(resolve(io.cwd, a.pos[0] as string), "the receipt");
      const openings = (a.flags.get("--opening") ?? []).map((f) => readJson(resolve(io.cwd, f), "an opening"));
      const v = await mods.sdk.verifyRelayReceipt(payload, openings);
      io.stdout(a.json ? `${JSON.stringify(v, null, 2)}\n` : `${v.valid ? "VALID" : "INVALID"}: ${Object.entries(v.checks).map(([k, x]) => `${k} ${x}`).join(", ")}\n${v.problems.map((p: string) => `  - ${p}\n`).join("")}`);
      return v.valid && (openings.length === 0 || v.checks.mandateBounds === "pass") ? 0 : 1;
    }
    if (cmd !== "demo") throw new UsageError(`unknown command "${cmd}"`);

    const need = parseNeed(readJson(resolve(io.cwd, a.one("--need") ?? join(REPO, "fixtures", "need-inference.json")), "the need"));
    const market = readJson(resolve(io.cwd, a.one("--market") ?? join(REPO, "fixtures", "market-inference.json")), "the market") as Market;
    const out = resolve(io.cwd, a.one("--out") ?? "scout-match-out");
    if (existsSync(out) && readdirSync(out).length && !readdirSync(out).includes(MARKER)) throw new UsageError(`--out ${out} already holds other files: choose a new or empty folder`);

    const relay = await startRelay(ex);
    let r;
    try {
      r = await runSession(mods, relay.url, need, market, (s) => io.stderr(`  · ${s}\n`));
    } finally {
      relay.stop();
    }
    mkdirSync(out, { recursive: true });
    const files = { receipt: "receipt.json", buyerOpening: "buyer-opening.json", sellerOpening: "seller-opening.json" };
    const reports = ["match-report.md", "session-recap.md", "dual-verification-checklist.md", "summary.json"];
    // The folder is new or this tool's own: clear what an earlier run wrote, so no receipt outlives the run that made it.
    for (const f of [...reports, ...Object.values(files)]) rmSync(join(out, f), { force: true });
    const show = (f: string) => relative(io.cwd, join(out, f)).split("\\").join("/");
    writeFileSync(join(out, MARKER), "Written by scout-match demo; replaced on every run.\n");
    writeFileSync(join(out, "match-report.md"), matchReport(r));
    writeFileSync(join(out, "session-recap.md"), sessionRecap(r));
    writeFileSync(join(out, "dual-verification-checklist.md"), dualChecklist(r, { receipt: show(files.receipt), buyerOpening: show(files.buyerOpening), sellerOpening: show(files.sellerOpening) }));
    writeFileSync(join(out, "summary.json"), `${JSON.stringify({ outcome: r.outcome, need: r.need.name, chosen: r.chosen && { seller: r.sellerLabels[r.chosen.owner], ask: r.chosen.ask }, room: r.room, receipt: r.receipt?.hash ?? null, verification: r.verification }, null, 2)}\n`);
    const written = [...reports];
    const save = (f: string, v: unknown) => (writeFileSync(join(out, f), `${JSON.stringify(v, null, 2)}\n`), written.push(f));
    if (r.receipt) save(files.receipt, r.receipt.payload);
    if (r.openings.buyer) save(files.buyerOpening, r.openings.buyer);
    if (r.openings.seller) save(files.sellerOpening, r.openings.seller);

    const ok = r.outcome === "CLEARED" && r.verification.buyer?.valid && r.verification.buyer.checks.mandateBounds === "pass" && r.verification.seller?.valid && r.verification.seller.checks.mandateBounds === "pass" && !r.verification.transcript;
    if (a.json) io.stdout(`${JSON.stringify({ outcome: r.outcome, ok: !!ok, out: show(""), receipt: r.receipt?.hash ?? null }, null, 2)}\n`);
    else {
      io.stdout(`\n${matchReport(r).replace(/^# .*\n\n/, "")}\n${sessionRecap(r).replace(/^# .*\n\n/, "")}\n`);
      // Only a cleared room has a receipt and a transcript check; the other outcomes say so instead of a verdict.
      if (r.outcome === "CLEARED")
        io.stdout(`${ok ? "VERIFIED" : "NOT VERIFIED"}: buyer-side check ${r.verification.buyer?.valid ? "valid" : "-"}, seller-side check ${r.verification.seller?.valid ? "valid" : "-"}, transcript ${r.verification.transcript ? "BROKEN" : "intact"}\n`);
      else if (r.outcome === "NO_QUALIFIED_COUNTERPARTY") io.stdout("NO MATCH: no counterparty met the need, so no room was opened and nothing was signed.\n");
      else io.stdout("NO DEAL: the room ended without a deal, so nothing was signed and there is no receipt to verify.\n");
      io.stdout(`Wrote ${show("")}: ${written.join(", ")}.\n`);
    }
    return ok ? 0 : 1;
  } catch (e) {
    if (e instanceof EnvError) return io.stderr(`scout-match: ${e.message}\n  fix: ${e.fix}\n`), 3;
    if (e instanceof NeedError || e instanceof PolicyError) return io.stderr(`scout-match: ${e.message}:\n${e.problems.map((p) => `  - ${p}`).join("\n")}\n`), 2;
    if (e instanceof UsageError || e instanceof InputError || e instanceof RegistryUsage) return io.stderr(`scout-match: ${e.message}\nRun scout-match --help for usage.\n`), 2;
    if (e instanceof RegistryError) return io.stderr(`scout-match: the registry was refused: ${e.message}. Nothing was written.\n`), 2;
    io.stderr(`scout-match: failed: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}
