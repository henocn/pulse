import { dirname } from "node:path";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createApi } from "./api/server.ts";
import { Brain } from "./brain/conversation.ts";
import { tick } from "./brain/heartbeat.ts";
import { ConsoleChannel } from "./channels/console.ts";
import { WebPushChannel } from "./channels/webpush.ts";
import type { Channel } from "./channels/types.ts";
import { assertRunnable, loadConfig, loadEnvFiles } from "./config.ts";
import { Cipher } from "./db/crypto.ts";
import { migrate, openDatabase } from "./db/database.ts";
import { Store } from "./db/store.ts";
import { AnthropicLlm } from "./llm/anthropic.ts";
import { FakeLlm } from "./llm/fake.ts";

loadEnvFiles();
const cfg = loadConfig();
assertRunnable(cfg);

mkdirSync(dirname(cfg.dbPath), { recursive: true, mode: 0o700 });
const db = openDatabase(cfg.dbPath);
const applied = migrate(db, fileURLToPath(new URL("../migrations", import.meta.url)));
if (applied.length > 0) console.log(`[db] applied migrations: ${applied.join(", ")}`);

const store = new Store(db, new Cipher(cfg.secrets.encryptionKey));
const llm = cfg.llm === "fake" ? new FakeLlm() : new AnthropicLlm(cfg);

const push = new WebPushChannel(cfg, store);
const channel: Channel = push.enabled ? push : new ConsoleChannel();

const brain = new Brain({
  cfg,
  store,
  llm,
  channel,
  now: () => new Date(),
  rng: Math.random,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
});

const server = createApi({ cfg, store, brain });

let ticking = false;
const heartbeat = setInterval(() => {
  if (ticking) return;
  ticking = true;
  tick(brain, new Date())
    .catch((err: unknown) => console.error("[heartbeat] error:", err instanceof Error ? err.message : err))
    .finally(() => {
      ticking = false;
    });
}, cfg.heartbeatSeconds * 1000);

server.listen(cfg.port, cfg.host, () => {
  console.log(`[pulse] listening on http://${cfg.host}:${cfg.port} (llm=${cfg.llm}, channel=${channel.name})`);
});

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  console.log(`[pulse] ${signal}: shutting down`);
  clearInterval(heartbeat);
  server.close();
  await brain.idle().catch(() => undefined);
  db.close();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
