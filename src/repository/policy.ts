import { basename, extname } from "node:path";
import type { SourceKind } from "../types.ts";

export const SOURCE_SUFFIXES = [".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs", ".cts", ".cjs", ".json"] as const;
export const CONFIG_NAMES: readonly string[] = [".ts", ".js", ".mts", ".mjs", ".cts", ".cjs"].map(
  (suffix) => `playwright.config${suffix}`,
);

const wordSet = (text: string): ReadonlySet<string> => new Set(text.trim().split(/\s+/u));

const DENIED_DIRS = wordSet(`
  .git .hg .svn .auth .cache .next .nuxt .output coverage node_modules
  playwright-report test-results .aws .docker .gnupg .kube .ssh .config secrets
`);
const BUILD_DIRS = wordSet("build dist out");
const DENIED_NAMES = wordSet(".htpasswd .netrc .npmrc .pypirc");
const SSH_KEYS = wordSet("ided25519 idecdsa iddsa idrsa");
const DENIED_SUFFIXES = wordSet(".env .key .p12 .pem .pfx .tfstate");
const BACKUP_SUFFIXES = [
  ".bak",
  ".backup",
  ".old",
  ".orig",
  ".original",
  ".save",
  ".swp",
  ".swo",
  ".temp",
  ".tmp",
  "~",
];
const CRED_WORDS = ["credential", "credentials", "secret", "secrets"] as const;
const CRED_TOKENS = wordSet("conf ini json toml yaml yml");
const STACK_SETUP_STEMS = wordSet("auth global-setup global-teardown global.setup global.teardown setup teardown");
const TEST_FILE_RE = /\.(?:spec|test)\.[cm]?[jt]sx?$/iu;
const CODE_FILE_RE = /\.[cm]?[jt]sx?$/iu;

export function classify(path: string, requested: SourceKind = "source"): SourceKind {
  const base = basename(path);
  const name = base.toLowerCase();
  if (CONFIG_NAMES.includes(base) || name.startsWith("tsconfig")) return "config";
  if (name === "package.json") return "package";
  const stem = basename(path, extname(path));
  const isSetup =
    name.includes(".setup.") ||
    name.includes(".teardown.") ||
    /(?:^|[._-])(auth|setup|teardown)(?:[._-]|$)/iu.test(stem);
  if (isSetup) {
    return "setup";
  }
  if (TEST_FILE_RE.test(name)) return "test";
  if (name.includes("fixture") || name === "test.ts" || name === "test.js") return "fixture";
  return requested;
}

export function stackSeedKind(path: string): SourceKind | null {
  const name = basename(path).toLowerCase();
  if (TEST_FILE_RE.test(name)) return "test";
  const stem = CODE_FILE_RE.test(name) ? name.replace(CODE_FILE_RE, "") : "";
  const isSetupStem = STACK_SETUP_STEMS.has(stem) || stem.endsWith(".setup") || stem.endsWith(".teardown");
  return stem && isSetupStem ? "setup" : null;
}

export function hardDenied(relative: string, inRepo = true): boolean {
  const segments = relative
    .toLowerCase()
    .split("/")
    .filter((part) => part !== "" && part !== ".");
  const parts = new Set(segments);
  const name = segments.at(-1) ?? "";
  const normalizedName = name.replace(/[^a-z0-9]/gu, "");
  const stem = (name.split(".")[0] ?? "").replace(/[^a-z0-9]/gu, "");
  const tokens = new Set(name.split(/[^a-z0-9]+/u));
  return (
    !parts.isDisjointFrom(DENIED_DIRS) ||
    (inRepo && !parts.isDisjointFrom(BUILD_DIRS)) ||
    name.startsWith(".env") ||
    DENIED_NAMES.has(name) ||
    SSH_KEYS.has(name.replace(/[-_]/gu, "")) ||
    stem.startsWith("clientsecret") ||
    normalizedName.includes("serviceaccount") ||
    normalizedName.includes("storagestate") ||
    ((tokens.has("auth") || stem.endsWith("auth")) && !tokens.isDisjointFrom(CRED_TOKENS)) ||
    CRED_WORDS.some((word) => tokens.has(word) || stem.endsWith(word)) ||
    BACKUP_SUFFIXES.some((suffix) => name.endsWith(suffix)) ||
    DENIED_SUFFIXES.has(extname(name))
  );
}

function matchBracket(pat: readonly string[], start: number, end: number, neg: boolean, cp: number): boolean {
  for (let k = start; k < end; k += 1) {
    const lo = pat[k]?.codePointAt(0) ?? 0;
    const hi = pat[k + 1] === "-" && k + 2 < end ? pat[k + 2]?.codePointAt(0) : undefined;
    if (hi !== undefined ? lo <= cp && cp <= hi : lo === cp) return !neg;
    if (hi !== undefined) k += 2;
  }
  return neg;
}

function globMatch(name: string, pattern: string): boolean {
  const chars = Array.from(name);
  const pat = Array.from(pattern);
  let pi = 0;
  let ni = 0;
  let starP = -1;
  let starN = 0;
  while (ni < chars.length) {
    const pc = pat[pi];
    if (pc === "*") {
      while (pat[pi] === "*") pi += 1;
      starP = pi;
      starN = ni;
      continue;
    }
    const neg = pc === "[" && pat[pi + 1] === "!";
    const first = pi + (neg ? 2 : 1);
    const end = pc === "[" ? pat.indexOf("]", pat[first] === "]" ? first + 1 : first) : -1;
    const matched =
      end > 0
        ? matchBracket(pat, first, end, neg, chars[ni]?.codePointAt(0) ?? 0)
        : pc === "?" || pc === chars[ni];
    if (matched) {
      pi = end > 0 ? end + 1 : pi + 1;
      ni += 1;
    } else if (starP >= 0) {
      pi = starP;
      starN += 1;
      ni = starN;
    } else {
      return false;
    }
  }
  while (pat[pi] === "*") pi += 1;
  return pi === pat.length;
}

export const matchesAnyGlob = (patterns: readonly string[], relative: string): boolean =>
  patterns.some((pattern) => globMatch(relative, pattern));

export const allowed = (
  filter: { include: readonly string[]; exclude: readonly string[] },
  relative: string,
): boolean =>
  !hardDenied(relative) &&
  !matchesAnyGlob(filter.exclude, relative) &&
  (filter.include.length === 0 || matchesAnyGlob(filter.include, relative));
