#!/usr/bin/env node
// Entry point. Plain JavaScript so that an old Node still gets a clear message instead of a syntax error.
const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 18)) {
  process.stderr.write(`scout-match: Node ${process.versions.node} cannot run TypeScript directly; install Node 22.18+ or 24\n`);
  process.exit(2);
}
// Bloom Exchange's scripts are ES modules in a package without "type": "module"; Node says so once per import. Exchange
// runs them with --disable-warning=MODULE_TYPELESS_PACKAGE_JSON; this does the same, and keeps every other warning.
process.removeAllListeners("warning");
process.on("warning", (w) => {
  if (w.code !== "MODULE_TYPELESS_PACKAGE_JSON") process.stderr.write(`${w.name}: ${w.message}\n`);
});
const { main } = await import("../src/cli.ts");
process.exitCode = await main(process.argv.slice(2), { stdout: (s) => process.stdout.write(s), stderr: (s) => process.stderr.write(s), cwd: process.cwd(), env: process.env });
