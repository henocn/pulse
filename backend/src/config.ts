import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type Effort = "low" | "medium" | "high";

export interface Config {
  port: number;
  host: string;
  secureCookies: boolean;
  trustProxy: boolean;
  dbPath: string;
  frontendDir: string;
  personaFile: string | null;
  userName: string;
  language: string;
  timezone: string;
  llm: "anthropic" | "fake";
  models: { chat: string; decision: string; reflection: string };
  chatEffort: Effort;
  /** Effort of the small decision calls (classification, initiative, extraction). */
  decisionEffort: Effort;
  /** Output cap of a conversation call. Thinking counts toward it, so it must leave room above the reply itself. */
  chatMaxTokens: number;
  quietHours: { startHour: number; endHour: number };
  limits: {
    maxSpontaneousPerDay: number;
    maxPendingActions: number;
    minGapSpontaneousMinutes: number;
    initiativeCheckMinutes: number;
    minSilenceBeforeInitiativeMinutes: number;
  };
  reply: {
    laterProbability: number;
    silentOnAckProbability: number;
    laterMinMinutes: number;
    laterMaxMinutes: number;
  };
  heartbeatSeconds: number;
  historyWindow: number;
  sessionHours: number;
  /** Public address of the app (https://…), required for passkeys; null disables them. */
  publicOrigin: string | null;
  /** Once a passkey exists, the app locks after this many idle minutes (0 = never). */
  lockMinutes: number;
  /** `preview`: show the start of the message instead of the neutral `body`. */
  notify: { title: string; body: string; preview: boolean };
  secrets: {
    encryptionKey: string;
    sessionSecret: string;
    passwordHash: string;
    anthropicApiKey: string;
    vapidPublic: string;
    vapidPrivate: string;
    vapidSubject: string;
  };
}

type Env = Record<string, string | undefined>;

function str(env: Env, key: string, def: string): string {
  const v = env[key];
  return v === undefined || v === "" ? def : v;
}

function num(env: Env, key: string, def: number): number {
  const v = env[key];
  if (v === undefined || v === "") return def;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`${key} must be a number`);
  return n;
}

function bool(env: Env, key: string, def: boolean): boolean {
  const v = env[key];
  if (v === undefined || v === "") return def;
  return ["1", "true", "yes", "on"].includes(v.toLowerCase());
}

function effortOf(env: Env, key: string, def: Effort): Effort {
  const v = str(env, key, def);
  if (v !== "low" && v !== "medium" && v !== "high") throw new Error(`${key} must be low, medium or high`);
  return v;
}

function originOf(env: Env, key: string): string | null {
  const v = env[key];
  if (v === undefined || v === "") return null;
  let url: URL;
  try {
    url = new URL(v);
  } catch {
    throw new Error(`${key} must be a URL such as https://pulse.example.com`);
  }
  if (url.protocol !== "https:" && url.hostname !== "localhost") {
    throw new Error(`${key} must use https (passkeys only work over HTTPS or on localhost)`);
  }
  return url.origin;
}

/**
 * Loads the local .env, then the secrets file it (or the shell) points to with PULSE_SECRETS_FILE.
 * Variables already set in the environment always win over both files.
 */
export function loadEnvFiles(cwd: string = process.cwd()): string[] {
  const loaded: string[] = [];
  const dotenv = resolve(cwd, ".env");
  if (existsSync(dotenv)) {
    process.loadEnvFile(dotenv);
    loaded.push(dotenv);
  }
  const secretsFile = process.env.PULSE_SECRETS_FILE;
  if (secretsFile) {
    const path = resolve(cwd, secretsFile);
    if (!existsSync(path)) throw new Error(`Secrets file not found: ${path} (PULSE_SECRETS_FILE)`);
    process.loadEnvFile(path);
    loaded.push(path);
  }
  return loaded;
}

export function loadConfig(env: Env = process.env): Config {
  const llm = str(env, "PULSE_LLM", "anthropic");
  if (llm !== "anthropic" && llm !== "fake") throw new Error("PULSE_LLM must be 'anthropic' or 'fake'");
  const effort = effortOf(env, "PULSE_CHAT_EFFORT", "medium");
  const decisionEffort = effortOf(env, "PULSE_DECISION_EFFORT", "low");
  const chatMaxTokens = num(env, "PULSE_CHAT_MAX_TOKENS", 8000);
  if (chatMaxTokens < 2000) throw new Error("PULSE_CHAT_MAX_TOKENS must be at least 2000 (thinking counts toward it)");
  return {
    port: num(env, "PULSE_PORT", 3010),
    host: str(env, "PULSE_HOST", "127.0.0.1"),
    secureCookies: bool(env, "PULSE_SECURE_COOKIES", false),
    trustProxy: bool(env, "PULSE_TRUST_PROXY", false),
    dbPath: resolve(str(env, "PULSE_DB_PATH", "./data/pulse.sqlite")),
    frontendDir: resolve(
      str(env, "PULSE_FRONTEND_DIR", fileURLToPath(new URL("../../frontend", import.meta.url))),
    ),
    personaFile: env.PULSE_PERSONA_FILE ? resolve(env.PULSE_PERSONA_FILE) : null,
    userName: str(env, "PULSE_USER_NAME", "friend"),
    language: str(env, "PULSE_LANGUAGE", "English"),
    timezone: str(env, "PULSE_TIMEZONE", "UTC"),
    llm,
    models: {
      chat: str(env, "PULSE_MODEL_CHAT", "claude-sonnet-5-5"),
      decision: str(env, "PULSE_MODEL_DECISION", "claude-haiku-5-5"),
      reflection: str(env, "PULSE_MODEL_REFLECTION", "claude-opus-5-5"),
    },
    chatEffort: effort,
    decisionEffort,
    chatMaxTokens,
    quietHours: {
      startHour: num(env, "PULSE_QUIET_START_HOUR", 23),
      endHour: num(env, "PULSE_QUIET_END_HOUR", 7),
    },
    limits: {
      maxSpontaneousPerDay: num(env, "PULSE_MAX_SPONTANEOUS_PER_DAY", 4),
      maxPendingActions: num(env, "PULSE_MAX_PENDING_ACTIONS", 50),
      minGapSpontaneousMinutes: num(env, "PULSE_MIN_GAP_SPONTANEOUS_MINUTES", 90),
      initiativeCheckMinutes: num(env, "PULSE_INITIATIVE_CHECK_MINUTES", 20),
      minSilenceBeforeInitiativeMinutes: num(env, "PULSE_MIN_SILENCE_BEFORE_INITIATIVE_MINUTES", 45),
    },
    reply: {
      laterProbability: num(env, "PULSE_REPLY_LATER_PROBABILITY", 0.22),
      silentOnAckProbability: num(env, "PULSE_SILENT_ON_ACK_PROBABILITY", 0.6),
      laterMinMinutes: num(env, "PULSE_REPLY_LATER_MIN_MINUTES", 5),
      laterMaxMinutes: num(env, "PULSE_REPLY_LATER_MAX_MINUTES", 15),
    },
    heartbeatSeconds: num(env, "PULSE_HEARTBEAT_SECONDS", 30),
    historyWindow: num(env, "PULSE_HISTORY_WINDOW", 30),
    sessionHours: num(env, "PULSE_SESSION_HOURS", 24 * 30),
    publicOrigin: originOf(env, "PULSE_PUBLIC_ORIGIN"),
    lockMinutes: Math.max(0, num(env, "PULSE_LOCK_MINUTES", 1)),
    notify: {
      title: str(env, "PULSE_NOTIFY_TITLE", "Pulse"),
      body: str(env, "PULSE_NOTIFY_BODY", "New message"),
      preview: bool(env, "PULSE_NOTIFY_PREVIEW", false),
    },
    secrets: {
      encryptionKey: str(env, "PULSE_ENCRYPTION_KEY", ""),
      sessionSecret: str(env, "PULSE_SESSION_SECRET", ""),
      passwordHash: str(env, "PULSE_PASSWORD_HASH", ""),
      anthropicApiKey: str(env, "ANTHROPIC_API_KEY", ""),
      vapidPublic: str(env, "PULSE_VAPID_PUBLIC_KEY", ""),
      vapidPrivate: str(env, "PULSE_VAPID_PRIVATE_KEY", ""),
      vapidSubject: str(env, "PULSE_VAPID_SUBJECT", "mailto:admin@example.invalid"),
    },
  };
}

/** Throws a readable error when a required secret is missing. */
export function assertRunnable(cfg: Config): void {
  const missing: string[] = [];
  if (!cfg.secrets.encryptionKey) missing.push("PULSE_ENCRYPTION_KEY");
  if (!cfg.secrets.sessionSecret) missing.push("PULSE_SESSION_SECRET");
  if (!cfg.secrets.passwordHash) missing.push("PULSE_PASSWORD_HASH (run: npm run set-password)");
  if (cfg.llm === "anthropic" && !cfg.secrets.anthropicApiKey) missing.push("ANTHROPIC_API_KEY");
  if (missing.length > 0) {
    throw new Error(`Missing configuration: ${missing.join(", ")}. Run "npm run init" first.`);
  }
}
