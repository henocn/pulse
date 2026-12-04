/**
 * Pre-commit guard: refuses to pass when files that would be committed contain a forbidden word
 * (first name, city, company, domain...) or something that looks like a secret.
 *
 * Forbidden words are NOT stored in the repository. Provide them with:
 *   PULSE_FORBIDDEN_WORDS="word1,word2"  or a file (one word per line) at PULSE_FORBIDDEN_FILE
 *   (default: ~/.pulse-forbidden-words).
 * Usage: node scripts/check-no-personal.ts
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));

function loadWords(): string[] {
  const words: string[] = [];
  if (process.env.PULSE_FORBIDDEN_WORDS) words.push(...process.env.PULSE_FORBIDDEN_WORDS.split(","));
  const file = process.env.PULSE_FORBIDDEN_FILE ?? join(homedir(), ".pulse-forbidden-words");
  if (existsSync(file)) words.push(...readFileSync(file, "utf8").split(/\r?\n/));
  return words.map((w) => w.trim().toLowerCase()).filter((w) => w.length >= 3 && !w.startsWith("#"));
}

const SECRET_PATTERNS: [string, RegExp][] = [
  ["Anthropic API key", /sk-ant-[A-Za-z0-9_-]{20,}/],
  ["private key block", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["encryption key assignment", /PULSE_(ENCRYPTION_KEY|SESSION_SECRET|VAPID_PRIVATE_KEY)\s*=\s*[A-Za-z0-9+/_=-]{20,}/],
  ["password hash", /scrypt\$\d+\$\d+\$\d+\$[A-Za-z0-9+/=_-]{16,}/],
];

const SKIP_DIRS = new Set(["node_modules", ".git", "data", "dist", ".next"]);
const SKIP_FILES = new Set(["CLAUDE.md", "personnage.md", "package-lock.json"]);

function candidateFiles(): string[] {
  try {
    const out = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out.split("\n").filter(Boolean).map((f) => join(root, f));
  } catch {
    // Not a git repository yet: walk the tree with the usual exclusions.
    const found: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        if (SKIP_DIRS.has(name) || SKIP_FILES.has(name)) continue;
        if (name === "secrets.env" || (name.startsWith(".env") && name !== ".env.example")) continue;
        if (/\.(sqlite3?|db|key)$/.test(name)) continue;
        const p = join(dir, name);
        const s = statSync(p);
        if (s.isDirectory()) walk(p);
        else found.push(p);
      }
    };
    walk(root);
    return found;
  }
}

const words = loadWords();
if (words.length === 0) {
  console.warn("warning: no forbidden words configured (PULSE_FORBIDDEN_WORDS or ~/.pulse-forbidden-words); only secret patterns are checked.");
}

const problems: string[] = [];
let scanned = 0;
for (const file of candidateFiles()) {
  if (SKIP_FILES.has(file.split(/[\\/]/).pop() ?? "")) continue;
  let text: string;
  try {
    if (statSync(file).size > 2_000_000) continue;
    text = readFileSync(file, "utf8");
  } catch {
    continue;
  }
  if (text.includes("\0")) continue;
  scanned++;
  const lower = text.toLowerCase();
  const rel = relative(root, file);
  for (const w of words) if (lower.includes(w)) problems.push(`${rel}: contains a forbidden word`);
  for (const [label, re] of SECRET_PATTERNS) if (re.test(text)) problems.push(`${rel}: looks like a secret (${label})`);
}

if (problems.length > 0) {
  console.error(`check:personal failed (${problems.length} problem(s)):`);
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}
console.log(`check:personal ok (${scanned} files scanned, ${words.length} forbidden words).`);
