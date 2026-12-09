import { relative, resolve } from "node:path";
import { loadSdk, preflightSdk } from "./exchange.ts";
import { keyAction, readRegistry } from "./registry.ts";

/**
 * scout-match registry verify | rotate | revoke: the registry's chain, and the only way an agent's pinned key changes.
 * A rotation pins a new key and a revocation pins none; both raise the agent's key epoch and retire the old key for
 * good. Nothing else can change a key: a card signed with another key stays KEY_CHANGED, with a retired one
 * STALE_EPOCH, and with any key for a revoked agent KEY_REVOKED.
 */
export type RegistryArgs = { sub: string; agentId: string | null; key: string | null; reason: string | null; registry: string; now: string | null; exchange: string };
export class RegistryUsage extends Error {}

const short = (s: string | null) => (s ? `${s.slice(0, 12)}…` : "none");

export async function registryMain(a: RegistryArgs, io: { stdout: (s: string) => void; cwd: string }): Promise<number> {
  if (a.now !== null && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(a.now)) throw new RegistryUsage("--now must be an ISO time in UTC, such as 2026-01-15T12:00:00Z");
  preflightSdk(a.exchange);
  const sdk = await loadSdk(a.exchange);
  const file = resolve(io.cwd, a.registry);
  const shown = relative(io.cwd, file).split("\\").join("/");
  if (a.sub === "verify") {
    const { entries, head, identities } = readRegistry(file, sdk.canonicalize);
    const L = [`VALID ${shown}: ${entries.length} entries, ${identities.size} agent(s), head ${head ? short(head) : "none"}`];
    for (const [agent, id] of [...identities].sort(([x], [y]) => (x < y ? -1 : 1))) L.push(`  ${agent}  ${id.revoked ? "REVOKED" : `key ${short(id.key)}`}  epoch ${id.epoch}${id.retired.length ? `  retired ${id.retired.map(short).join(", ")}` : ""}`);
    io.stdout(`${L.join("\n")}\n`);
    return 0;
  }
  if (a.sub !== "rotate" && a.sub !== "revoke") throw new RegistryUsage(`unknown registry command "${a.sub}": verify, rotate or revoke`);
  if (!a.agentId) throw new RegistryUsage(`registry ${a.sub} needs the agent id, such as qwen-midprice.sellers.example`);
  if (!a.reason) throw new RegistryUsage(`registry ${a.sub} needs --reason "<why>": the entry records it`);
  if (a.sub === "rotate" && !a.key) throw new RegistryUsage("registry rotate needs --key <the agent's new Ed25519 public key>");
  const r = keyAction(file, a.sub === "rotate" ? "rotation" : "revocation", a.agentId, a.sub === "rotate" ? a.key : null, a.reason, a.now ?? new Date().toISOString(), sdk.canonicalize);
  const id = r.identity;
  if (r.outcome === "DUPLICATE_IGNORED") io.stdout(`DUPLICATE_IGNORED ${a.agentId}: ${a.sub === "rotate" ? `${short(a.key)} is already its pinned key` : "already revoked"}; nothing appended (epoch ${id.epoch})\n`);
  else io.stdout(`${a.sub === "rotate" ? "ROTATED" : "REVOKED"} ${a.agentId}: ${a.sub === "rotate" ? `pins ${short(id.key)}` : "no key pinned"} at key epoch ${id.epoch}; retired ${short(r.entry?.retired ?? null)}; entry ${r.entry?.seq} in ${shown}\n`);
  return 0;
}
