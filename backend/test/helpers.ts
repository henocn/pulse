import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Brain } from "../src/brain/conversation.ts";
import type { Channel } from "../src/channels/types.ts";
import { loadConfig, type Config } from "../src/config.ts";
import { Cipher, generateKeyBase64, hashPassword } from "../src/db/crypto.ts";
import { migrate, openDatabase } from "../src/db/database.ts";
import { Store } from "../src/db/store.ts";
import { FakeLlm } from "../src/llm/fake.ts";

export const MIGRATIONS = fileURLToPath(new URL("../migrations", import.meta.url));
export const PASSWORD = "correct horse battery";

export class CountingChannel implements Channel {
  readonly name = "test";
  count = 0;
  async notify(): Promise<void> {
    this.count++;
  }
}

export interface Env {
  cfg: Config;
  store: Store;
  llm: FakeLlm;
  channel: CountingChannel;
  brain: Brain;
  clock: { now: Date };
  dir: string;
  cleanup(): void;
}

/** A complete brain on a temporary encrypted database, with a controllable clock and a fixed random source. */
export function makeEnv(overrides: Record<string, string> = {}, rngValue = 0.5): Env {
  const dir = mkdtempSync(join(tmpdir(), "pulse-test-"));
  const cfg = loadConfig({
    PULSE_LLM: "fake",
    PULSE_TIMEZONE: "UTC",
    PULSE_USER_NAME: "Sam",
    PULSE_DB_PATH: join(dir, "pulse.sqlite"),
    PULSE_ENCRYPTION_KEY: generateKeyBase64(),
    PULSE_SESSION_SECRET: "test-session-secret",
    PULSE_PASSWORD_HASH: hashPassword(PASSWORD),
    ...overrides,
  });
  const db = openDatabase(cfg.dbPath);
  migrate(db, MIGRATIONS);
  const store = new Store(db, new Cipher(cfg.secrets.encryptionKey));
  const llm = new FakeLlm();
  const channel = new CountingChannel();
  const clock = { now: new Date("2026-03-10T12:00:00Z") };
  const brain = new Brain({
    cfg,
    store,
    llm,
    channel,
    now: () => clock.now,
    rng: () => rngValue,
    sleep: async () => {},
    personaText: "You are a test companion.",
  });
  return {
    cfg,
    store,
    llm,
    channel,
    brain,
    clock,
    dir,
    cleanup() {
      try {
        db.close();
      } catch {
        // already closed
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
