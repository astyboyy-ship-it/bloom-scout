/**
 * Where the two demos find the other repositories, and what to type when one is missing or out of date:
 * bloom-boundary and bloom-gate beside this repository (a clone made before the rename, ../bloom-boundary-kit,
 * also works) or at BLOOM_BOUNDARY_DIR / BLOOM_GATE_DIR, and a bloom-exchange clone at BLOOM_EXCHANGE_DIR or
 * ../bloom-exchange (only its SDK source is read, so no npm install). Like scout-match's own preflight, each check
 * names what it looked for and the one command that fixes it, then exits 3.
 */
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { EnvError, EXCHANGE_URL, locateExchange, preflightSdk } from "../src/exchange.ts";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OWNER = EXCHANGE_URL.slice(0, EXCHANGE_URL.lastIndexOf("/") + 1);
const beside = (...names: string[]) => names.map((n) => join(REPO, "..", n)).find((d) => existsSync(d)) ?? join(REPO, "..", names[0]);
export const KIT = resolve(process.env.BLOOM_BOUNDARY_DIR ?? beside("bloom-boundary", "bloom-boundary-kit"));
export const GATE = resolve(process.env.BLOOM_GATE_DIR ?? join(REPO, "..", "bloom-gate"));
export const EX = locateExchange(undefined, process.env);

const SIBLINGS = {
  "bloom-boundary": { dir: KIT, bin: "bin/boundary.mjs", env: "BLOOM_BOUNDARY_DIR" },
  "bloom-gate": { dir: GATE, bin: "bin/gate.js", env: "BLOOM_GATE_DIR" },
} as const;
export type Need = { repo: keyof typeof SIBLINGS; file: string; what: string };

export function preflightChain(script: string, needs: Need[]): void {
  try {
    for (const { repo, file, what } of needs) {
      const s = SIBLINGS[repo];
      if (existsSync(join(s.dir, file))) continue;
      if (!existsSync(join(s.dir, s.bin)))
        throw new EnvError(`${repo} was not found at ${s.dir} (no ${s.bin} there).`, `git clone ${OWNER}${repo} beside bloom-scout, or set ${s.env}`);
      throw new EnvError(`The ${repo} checkout at ${s.dir} predates ${what} (no ${file} there).`, `git -C "${s.dir}" switch main && git -C "${s.dir}" pull --ff-only`);
    }
    try {
      preflightSdk(EX);
    } catch (e) {
      // The same check as scout-match's, with the fix for a script: the demos take no --exchange flag.
      throw e instanceof EnvError ? new EnvError(e.message, `git clone ${EXCHANGE_URL} beside bloom-scout, or set BLOOM_EXCHANGE_DIR`) : e;
    }
  } catch (e) {
    if (!(e instanceof EnvError)) throw e;
    process.stderr.write(`${script}: ${e.message}\n  fix: ${e.fix}\n`);
    process.exit(3);
  }
}
