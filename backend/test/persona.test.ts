import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildStableSystem, loadPersonaText } from "../src/brain/persona.ts";
import { loadConfig } from "../src/config.ts";

test("a configured persona file is loaded and its variables are filled in", () => {
  const dir = mkdtempSync(join(tmpdir(), "pulse-persona-"));
  try {
    const file = join(dir, "persona.md");
    writeFileSync(file, "You tease {{user_name}} a little.\n");
    const cfg = loadConfig({ PULSE_PERSONA_FILE: file, PULSE_USER_NAME: "Sam" });
    assert.equal(loadPersonaText(cfg), "You tease {{user_name}} a little.");
    assert.match(buildStableSystem(cfg), /You tease Sam a little\./);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a configured persona file that is missing or empty stops the start", () => {
  const dir = mkdtempSync(join(tmpdir(), "pulse-persona-"));
  try {
    assert.throws(() => loadPersonaText(loadConfig({ PULSE_PERSONA_FILE: join(dir, "nope.md") })), /not found/);
    const empty = join(dir, "empty.md");
    writeFileSync(empty, "  \n");
    assert.throws(() => loadPersonaText(loadConfig({ PULSE_PERSONA_FILE: empty })), /empty/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
