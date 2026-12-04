import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const CONFIG_URL = new URL("../src/config.ts", import.meta.url).href;

/** Runs loadEnvFiles in a fresh process (it writes to process.env) and returns the variables asked for. */
function loadIn(dir: string, env: Record<string, string> = {}): Record<string, string | undefined> {
  const code = `import { loadEnvFiles } from ${JSON.stringify(CONFIG_URL)};
loadEnvFiles();
const e = process.env;
console.log(JSON.stringify({ name: e.PULSE_USER_NAME, key: e.PULSE_ENCRYPTION_KEY, llm: e.PULSE_LLM }));`;
  const out = execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", "--input-type=module", "-e", code], {
    cwd: dir,
    env: { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "", ...env },
    encoding: "utf8",
  });
  return JSON.parse(out) as Record<string, string | undefined>;
}

test(".env can point to the secrets file; the shell still wins over both files", () => {
  const dir = mkdtempSync(join(tmpdir(), "pulse-env-"));
  try {
    const secrets = join(dir, "elsewhere-secrets.env");
    writeFileSync(secrets, "PULSE_ENCRYPTION_KEY=from-secrets\n");
    writeFileSync(join(dir, ".env"), `PULSE_SECRETS_FILE="${secrets.replace(/\\/g, "/")}"\nPULSE_USER_NAME=from-dotenv\nPULSE_LLM=fake\n`);
    assert.deepEqual(loadIn(dir), { name: "from-dotenv", key: "from-secrets", llm: "fake" });
    assert.equal(loadIn(dir, { PULSE_LLM: "anthropic" }).llm, "anthropic");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a secrets file that does not exist stops the start", () => {
  const dir = mkdtempSync(join(tmpdir(), "pulse-env-"));
  try {
    writeFileSync(join(dir, ".env"), "PULSE_SECRETS_FILE=./missing.env\n");
    assert.throws(() => loadIn(dir));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
