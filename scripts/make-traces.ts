import { spawnSync } from "node:child_process";
import { cpSync, existsSync, globSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { playwright: { type: "string" }, dest: { type: "string" } } });
if ((values.playwright === undefined) !== (values.dest === undefined)) throw new Error("--playwright and --dest go together");
const source = join(import.meta.dirname, "..", "tests", "fixtures", "playwright_repo");
const fixture = values.dest === undefined ? source : resolve(values.dest);
const scenarios = join(fixture, "scenarios");

function run(command: string, args: string[], cwd: string, expected: number): void {
  const result = spawnSync(command, args, { cwd, stdio: "inherit", env: { ...process.env, CI: "" } });
  if (result.status !== expected) {
    throw new Error(`${command} ${args.join(" ")} in ${cwd} exited ${result.status}, expected ${expected}`);
  }
}

if (values.playwright !== undefined) {
  if (existsSync(fixture)) throw new Error(`--dest ${fixture} already exists`);
  cpSync(source, fixture, { recursive: true, filter: (path) => !/[/\\](node_modules|test-results|\.auth)$/u.test(path) });
  rmSync(join(fixture, "package-lock.json"));
  const manifest = join(fixture, "package.json");
  writeFileSync(manifest, readFileSync(manifest, "utf8").replace(/"@playwright\/test": "[^"]+"/u, `"@playwright/test": "${values.playwright}"`));
  run("npm", ["install", "--no-audit", "--no-fund"], fixture, 0);
} else {
  run("npm", ["ci", "--no-audit", "--no-fund"], fixture, 0);
}
run("npx", ["playwright", "install", "chromium"], fixture, 0);
for (const dir of [join(fixture, "test-results"), join(scenarios, "test-results")]) {
  rmSync(dir, { recursive: true, force: true });
}
run("npm", ["run", "test:e2e"], fixture, 1);
run(join(fixture, "node_modules", ".bin", "playwright"), ["test"], scenarios, 1);

const rootTraces = globSync("test-results/*/trace.zip", { cwd: fixture });
for (const prefix of ["assertion-", "checkout-"]) {
  if (!rootTraces.some((path) => path.startsWith(`test-results/${prefix}`))) {
    throw new Error(`fixture root produced no ${prefix} trace`);
  }
}

const prefixes = [...new Set(readdirSync(join(scenarios, "tests")).map((name) => name.slice(0, 2)))].sort();
const counts = prefixes.map((prefix) => [prefix, globSync(`test-results/${prefix}-*/trace.zip`, { cwd: scenarios }).length] as const);
const missing = counts.filter(([, count]) => count === 0).map(([prefix]) => prefix);
const flaky = counts.find(([prefix]) => prefix === "41")?.[1];
process.stdout.write(`${counts.map(([prefix, count]) => `${prefix} ${count}`).join("\n")}\n`);
if (missing.length > 0) throw new Error(`no trace for scenario prefixes: ${missing.join(", ")}`);
if (flaky !== 2) throw new Error(`scenario 41 should produce 2 traces, got ${flaky}`);
if (!existsSync(join(fixture, "playwright", ".auth", "user.json"))) throw new Error("auth setup did not run");
process.stdout.write(`traces ok: ${rootTraces.length} root, ${counts.length} scenario prefixes\n`);
