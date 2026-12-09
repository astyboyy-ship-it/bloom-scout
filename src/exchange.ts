import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * Bloom Scout Match runs on public Bloom Exchange code, never a copy of it: the relay, the SDK, the schemas and
 * Exchange's own reference sellers are loaded from a bloom-exchange checkout (main branch). This file finds that
 * checkout, says exactly what is missing when something is, and starts a local relay on a free port.
 */
export const EXCHANGE_URL = "https://github.com/astyboyy-ship-it/bloom-exchange";

export class EnvError extends Error {
  readonly fix: string;
  constructor(message: string, fix: string) {
    super(message);
    this.fix = fix;
  }
}

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function locateExchange(flag: string | undefined, env: NodeJS.ProcessEnv): string {
  return resolve(flag ?? env.BLOOM_EXCHANGE_DIR ?? join(REPO, "..", "bloom-exchange"));
}

/** Each check names what it looked for and the one command that fixes it. */
export function preflight(dir: string): void {
  if (!existsSync(join(dir, "packages", "sdk", "src", "index.ts")))
    throw new EnvError(`Bloom Exchange was not found at ${dir} (no packages/sdk/src/index.ts there).`, `git clone ${EXCHANGE_URL} beside bloom-scout, or pass --exchange <path> / set BLOOM_EXCHANGE_DIR`);
  if (!existsSync(join(dir, "apps", "relay", "src", "app.ts")) || !existsSync(join(dir, "scripts", "seed-sellers.ts")))
    throw new EnvError(`The bloom-exchange checkout at ${dir} has no relay (apps/relay) or reference sellers (scripts/seed-sellers.ts).`, "check out its main branch: git -C <bloom-exchange> checkout main");
  if (!existsSync(join(dir, "node_modules", "hono")))
    throw new EnvError("Bloom Exchange's dependencies are not installed (no node_modules/hono).", `cd ${dir} && npm ci`);
  if (!existsSync(join(dir, "packages", "sdk", "dist", "index.js")))
    throw new EnvError("Bloom Exchange's packages are not built (no packages/sdk/dist), and its relay imports them.", `cd ${dir} && npm run build:packages`);
}

/**
 * Discovery needs less: the SDK's canonical JSON, its Agent Card verifier and its agent key, plain TypeScript with no
 * dependencies, so a clone without `npm ci` is enough. Scout Match signs and checks nothing with code of its own.
 */
export function preflightSdk(dir: string): void {
  if (!["canonical.ts", "verify.ts", "agent-key.ts"].every((f) => existsSync(join(dir, "packages", "sdk", "src", f))))
    throw new EnvError(`Bloom Exchange was not found at ${dir} (no packages/sdk/src/verify.ts there).`, `git clone ${EXCHANGE_URL} beside bloom-scout, or pass --exchange <path> / set BLOOM_EXCHANGE_DIR`);
}

export type Jwk = { kid: string; x: string };
export type Sdk = {
  canonicalize: (value: unknown) => string;
  verifyAgentCard: (card: unknown) => Promise<{ valid: boolean; kid: string | null }>;
  cardKeys: (card: unknown) => Jwk[];
  AgentKey: { fromSeed(seed: string): Promise<{ publicKey: string; sign(message: string): Promise<string> }> };
};

export async function loadSdk(dir: string): Promise<Sdk> {
  const load = (f: string) => import(pathToFileURL(join(dir, "packages", "sdk", "src", f)).href);
  const [canonical, verify, key] = await Promise.all([load("canonical.ts"), load("verify.ts"), load("agent-key.ts")]);
  return { canonicalize: canonical.canonicalize, verifyAgentCard: verify.verifyAgentCard, cardKeys: verify.cardKeys, AgentKey: key.AgentKey };
}

/** The modules this kit uses, loaded from the checkout by file URL (Node runs their TypeScript directly). */
export async function loadExchange(dir: string) {
  const load = (p: string) => import(pathToFileURL(join(dir, p)).href);
  const [sdk, schemas, sellers] = await Promise.all([load("packages/sdk/src/index.ts"), load("packages/schemas/src/index.ts"), load("scripts/seed-sellers.ts")]);
  return { sdk, schemas, sellers };
}
export type ExchangeModules = Awaited<ReturnType<typeof loadExchange>>;

const freePort = () =>
  new Promise<number>((done, fail) => {
    const s = createServer();
    s.once("error", fail);
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      s.close(() => (a && typeof a === "object" ? done(a.port) : fail(new Error("no port"))));
    });
  });

/**
 * Starts Exchange's own relay (apps/relay/src/main.ts) as a child process with its in-memory store: nothing is
 * persisted and nothing leaves this machine. Resolves once /health answers.
 */
export async function startRelay(dir: string): Promise<{ url: string; stop: () => void; child: ChildProcess }> {
  const port = await freePort();
  const child = spawn(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "src/main.ts"], {
    cwd: join(dir, "apps", "relay"),
    env: { ...process.env, PORT: String(port), HOST: "127.0.0.1", NODE_ENV: "development", DATABASE_URL: "", UPSTASH_REDIS_REST_URL: "", UPSTASH_REDIS_REST_TOKEN: "" },
    stdio: ["ignore", "ignore", "pipe"],
    windowsHide: true,
  });
  let err = "";
  child.stderr?.on("data", (d) => (err += String(d)));
  const url = `http://127.0.0.1:${port}`;
  const stop = () => {
    if (child.exitCode === null) child.kill();
  };
  const until = Date.now() + 30_000;
  while (Date.now() < until) {
    if (child.exitCode !== null) throw new EnvError(`The local relay exited (${child.exitCode}): ${err.trim().split("\n").slice(-2).join(" ")}`, `cd ${dir} && npm ci && npm run build:packages`);
    try {
      const h = (await (await fetch(`${url}/health`)).json()) as { ok?: boolean };
      if (h.ok) return { url, stop, child };
    } catch {
      /* not listening yet */
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  stop();
  throw new EnvError("The local relay did not answer /health within 30 s.", `run it by hand to see why: cd ${dir} && npm run relay`);
}
