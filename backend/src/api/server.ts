import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize, sep } from "node:path";
import type { Brain } from "../brain/conversation.ts";
import type { Config } from "../config.ts";
import { readSession, signSession, verifyPassword } from "../db/crypto.ts";
import type { AttachmentKind, Store } from "../db/store.ts";
import { Passkeys } from "./passkeys.ts";

export interface ApiDeps {
  cfg: Config;
  store: Store;
  brain: Brain;
}

const MAX_BODY = 64 * 1024;
const MAX_MESSAGE_CHARS = 4000;
const COOKIE = "pulse_session";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json",
  ".json": "application/json",
  ".ico": "image/x-icon",
};

const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
};

/** Sliding-window limiter for failed logins: per client address and globally (there is a single account). */
export class LoginLimiter {
  readonly #byKey = new Map<string, number[]>();
  readonly #max: number;
  readonly #windowMs: number;

  constructor(max = 5, windowMs = 15 * 60_000) {
    this.#max = max;
    this.#windowMs = windowMs;
  }

  #recent(key: string, now: number): number[] {
    const list = (this.#byKey.get(key) ?? []).filter((t) => now - t < this.#windowMs);
    this.#byKey.set(key, list);
    return list;
  }

  isBlocked(ip: string, now: number): boolean {
    return this.#recent(ip, now).length >= this.#max || this.#recent("*", now).length >= this.#max * 6;
  }

  recordFailure(ip: string, now: number): void {
    this.#recent(ip, now).push(now);
    this.#recent("*", now).push(now);
  }

  reset(ip: string): void {
    this.#byKey.delete(ip);
  }
}

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function json(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(data),
    "Cache-Control": "no-store",
    ...SECURITY_HEADERS,
    ...extra,
  });
  res.end(data);
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, "body too large");
    chunks.push(chunk as Buffer);
  }
  if (size === 0) return {};
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error();
    return parsed as Record<string, unknown>;
  } catch {
    throw new HttpError(400, "invalid JSON");
  }
}

const MAX_UPLOAD = 12 * 1024 * 1024;
const MAX_TEXT_FILE = 200 * 1024;
const MAX_ATTACHMENTS_PER_MESSAGE = 4;

async function readRaw(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new HttpError(413, "file too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

/** Accepted files, checked by their first bytes rather than trusting the declared type. */
function classifyUpload(mime: string, data: Buffer): { kind: AttachmentKind; mime: string } | null {
  const starts = (...bytes: number[]) => bytes.every((b, i) => data[i] === b);
  if (starts(0xff, 0xd8, 0xff)) return { kind: "image", mime: "image/jpeg" };
  if (starts(0x89, 0x50, 0x4e, 0x47)) return { kind: "image", mime: "image/png" };
  if (starts(0x47, 0x49, 0x46, 0x38)) return { kind: "image", mime: "image/gif" };
  if (data.subarray(0, 4).toString("latin1") === "RIFF" && data.subarray(8, 12).toString("latin1") === "WEBP") return { kind: "image", mime: "image/webp" };
  if (data.subarray(0, 5).toString("latin1") === "%PDF-") return { kind: "pdf", mime: "application/pdf" };
  if (mime.startsWith("text/") && data.length <= MAX_TEXT_FILE) {
    const text = data.toString("utf8");
    if (!text.includes("\uFFFD") && !text.includes("\u0000")) return { kind: "text", mime: "text/plain" };
  }
  return null;
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function createApi(deps: ApiDeps): Server {
  const { cfg, store, brain } = deps;
  const limiter = new LoginLimiter();
  const ttlSeconds = Math.round(cfg.sessionHours * 3600);

  const clientIp = (req: IncomingMessage): string => {
    if (cfg.trustProxy) {
      const fwd = req.headers["x-forwarded-for"];
      const first = (Array.isArray(fwd) ? fwd[0] : fwd)?.split(",")[0]?.trim();
      if (first) return first;
    }
    return req.socket.remoteAddress ?? "unknown";
  };

  const passkeys = cfg.publicOrigin
    ? new Passkeys(store, { origin: cfg.publicOrigin, rpName: "Pulse", userName: cfg.userName })
    : null;

  // Last request of each session, kept in memory: after a restart every session starts locked.
  const lockMs = cfg.lockMinutes * 60_000;
  const lastSeen = new Map<string, number>();
  const lockApplies = (): boolean => passkeys !== null && lockMs > 0 && store.hasPasskeys();

  const sessionOf = (req: IncomingMessage) => {
    const token = parseCookies(req.headers.cookie)[COOKIE];
    return token === undefined ? null : readSession(cfg.secrets.sessionSecret, token);
  };

  /** "locked": a valid session left idle too long; it opens again with a passkey or the password. */
  const sessionState = (req: IncomingMessage, now: number): { state: "none" | "locked" | "open"; sid?: string } => {
    const claims = sessionOf(req);
    if (claims === null || store.isSessionRevoked(claims.sid)) return { state: "none" };
    if (lockApplies()) {
      const seen = lastSeen.get(claims.sid);
      if (seen === undefined || now - seen > lockMs) return { state: "locked", sid: claims.sid };
    }
    return { state: "open", sid: claims.sid };
  };

  const touch = (sid: string, now: number): void => {
    lastSeen.set(sid, now);
    if (lastSeen.size > 50) {
      const horizon = Math.max(lockMs, 3600_000);
      for (const [s, t] of lastSeen) if (now - t > horizon) lastSeen.delete(s);
    }
  };

  /** Starts a fresh session (and ends the one the request carried, if any). */
  const openSession = (req: IncomingMessage, now: number): string => {
    const previous = sessionOf(req);
    if (previous) {
      store.revokeSession(previous.sid, new Date(previous.exp * 1000).toISOString(), new Date(now).toISOString());
      lastSeen.delete(previous.sid);
    }
    const token = signSession(cfg.secrets.sessionSecret, ttlSeconds, now);
    const claims = readSession(cfg.secrets.sessionSecret, token, now);
    if (claims) touch(claims.sid, now);
    return `${COOKIE}=${encodeURIComponent(token)}; ${cookieAttrs(ttlSeconds)}`;
  };

  const sameOrigin = (req: IncomingMessage): boolean => {
    const origin = req.headers.origin;
    if (!origin) return true; // non-browser client; the cookie is SameSite=Strict anyway
    const hostHeader = cfg.trustProxy && req.headers["x-forwarded-host"] ? req.headers["x-forwarded-host"] : req.headers.host;
    const host = Array.isArray(hostHeader) ? hostHeader[0] : hostHeader;
    try {
      return new URL(origin).host === host;
    } catch {
      return false;
    }
  };

  const cookieAttrs = (maxAge: number): string =>
    `Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${cfg.secureCookies ? "; Secure" : ""}`;

  async function route(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const method = req.method ?? "GET";
    const path = url.pathname;

    if (method !== "GET" && method !== "HEAD" && !sameOrigin(req)) throw new HttpError(403, "cross-origin request refused");

    if (path === "/api/health" && method === "GET") return json(res, 200, { ok: true });

    if (path === "/api/login" && method === "POST") {
      const ip = clientIp(req);
      const now = Date.now();
      if (limiter.isBlocked(ip, now)) throw new HttpError(429, "too many attempts, try again later");
      const body = await readJson(req);
      const password = typeof body.password === "string" ? body.password : "";
      if (!password || !verifyPassword(password, cfg.secrets.passwordHash)) {
        limiter.recordFailure(ip, now);
        throw new HttpError(401, "invalid credentials");
      }
      limiter.reset(ip);
      return json(res, 200, { ok: true }, { "Set-Cookie": openSession(req, now) });
    }

    if (path === "/api/passkey/login/options" && method === "POST") {
      if (limiter.isBlocked(clientIp(req), Date.now())) throw new HttpError(429, "too many attempts, try again later");
      const options = passkeys ? await passkeys.authenticationOptions() : null;
      if (!options) throw new HttpError(404, "no passkey registered");
      return json(res, 200, { options });
    }

    if (path === "/api/passkey/login" && method === "POST") {
      const ip = clientIp(req);
      const now = Date.now();
      if (limiter.isBlocked(ip, now)) throw new HttpError(429, "too many attempts, try again later");
      const body = await readJson(req);
      if (!passkeys || !(await passkeys.verifyAuthentication(body.credential, now))) {
        limiter.recordFailure(ip, now);
        throw new HttpError(401, "passkey not accepted");
      }
      limiter.reset(ip);
      return json(res, 200, { ok: true }, { "Set-Cookie": openSession(req, now) });
    }

    if (path === "/api/logout" && method === "POST") {
      // Clearing the cookie is not enough: a copy of it would stay valid until it expires.
      const claims = sessionOf(req);
      if (claims) {
        store.revokeSession(claims.sid, new Date(claims.exp * 1000).toISOString(), new Date().toISOString());
        lastSeen.delete(claims.sid);
      }
      return json(res, 200, { ok: true }, { "Set-Cookie": `${COOKIE}=; ${cookieAttrs(0)}` });
    }

    if (path === "/api/me" && method === "GET") {
      const { state } = sessionState(req, Date.now());
      const open = state === "open";
      return json(res, 200, {
        authenticated: open,
        locked: state === "locked",
        passkeys: { available: passkeys !== null, registered: passkeys !== null && store.hasPasskeys() },
        lockSeconds: lockApplies() ? cfg.lockMinutes * 60 : 0,
        ...(open ? { userName: cfg.userName } : {}),
      });
    }

    if (path.startsWith("/api/")) {
      const now = Date.now();
      const { state, sid } = sessionState(req, now);
      if (state !== "open" || sid === undefined) throw new HttpError(401, state === "locked" ? "locked" : "not authenticated");
      touch(sid, now);
      return authedRoute(req, res, url, method, path);
    }

    if (method === "GET" || method === "HEAD") return serveStatic(res, path, method === "HEAD");
    throw new HttpError(405, "method not allowed");
  }

  async function authedRoute(req: IncomingMessage, res: ServerResponse, url: URL, method: string, path: string): Promise<void> {
    if (path === "/api/messages" && method === "GET") {
      const after = url.searchParams.get("after");
      const afterId = after !== null && /^\d+$/.test(after) ? Number(after) : undefined;
      const messages = store.listMessages(afterId !== undefined ? { afterId, limit: 200 } : { limit: 100 });
      const files = store.attachmentsFor(messages.map((m) => m.id));
      const status = (r: { deliveredAt: string | null; readAt: string | null }) =>
        r.readAt ? "read" : r.deliveredAt ? "delivered" : "sent";
      return json(res, 200, {
        messages: messages.map((m) => ({
          id: m.id,
          role: m.role,
          text: m.text,
          createdAt: m.createdAt,
          ...(m.role === "user" ? { status: status(m) } : {}),
          ...(files.has(m.id) ? { attachments: files.get(m.id)?.map((a) => ({ id: a.id, kind: a.kind, name: a.name, size: a.size })) } : {}),
        })),
        presence: brain.presence(new Date()),
        // Ticks of messages already on screen change later (delivered, read): the app updates them from here.
        receipts: store.recentReceipts(30).map((r) => ({ id: r.id, status: status(r) })),
      });
    }

    if (path === "/api/messages" && method === "POST") {
      const body = await readJson(req);
      const text = typeof body.text === "string" ? body.text.trim() : "";
      const attachments = Array.isArray(body.attachments) ? body.attachments : [];
      if (attachments.length > MAX_ATTACHMENTS_PER_MESSAGE || !attachments.every((a) => Number.isInteger(a) && (a as number) > 0)) {
        throw new HttpError(400, "invalid attachments");
      }
      if (!text && attachments.length === 0) throw new HttpError(400, "empty message");
      if (text.length > MAX_MESSAGE_CHARS) throw new HttpError(413, "message too long");
      for (const a of attachments as number[]) {
        const found = store.getAttachment(a);
        if (!found || found.messageId !== null) throw new HttpError(400, "invalid attachments");
      }
      const id = brain.receive(text, attachments as number[]);
      void brain.processInbound(id).catch((err: unknown) => {
        console.error("[brain] processInbound failed:", err instanceof Error ? err.message : err);
      });
      return json(res, 201, { id });
    }

    if (path === "/api/attachments" && method === "POST") {
      const data = await readRaw(req, MAX_UPLOAD);
      if (data.length === 0) throw new HttpError(400, "empty file");
      const declared = String(req.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
      const type = classifyUpload(declared, data);
      if (!type) throw new HttpError(415, "unsupported file (photos, PDF and plain text only)");
      let name: string | null = null;
      try {
        const raw = req.headers["x-file-name"];
        name = typeof raw === "string" && raw ? decodeURIComponent(raw).slice(0, 200) : null;
      } catch {
        name = null;
      }
      const id = store.addAttachment({ kind: type.kind, mime: type.mime, name, data }, new Date().toISOString());
      return json(res, 201, { id, kind: type.kind });
    }

    const file = /^\/api\/attachments\/(\d+)$/.exec(path);
    if (file && method === "GET") {
      const a = store.getAttachment(Number(file[1]));
      if (!a) throw new HttpError(404, "not found");
      const filename = (a.name ?? (a.kind === "pdf" ? "document.pdf" : a.kind === "text" ? "note.txt" : "photo")).replace(/[^\w.\- ]/g, "_");
      res.writeHead(200, {
        "Content-Type": a.kind === "text" ? "text/plain; charset=utf-8" : a.mime,
        "Content-Length": a.data.length,
        "Cache-Control": "no-store",
        "Content-Disposition": `${a.kind === "image" ? "inline" : "attachment"}; filename="${filename}"`,
        ...SECURITY_HEADERS,
      });
      res.end(a.data);
      return;
    }

    if (path === "/api/push/key" && method === "GET") {
      return json(res, 200, { publicKey: cfg.secrets.vapidPublic || null });
    }

    if (path === "/api/push/subscribe" && method === "POST") {
      const body = await readJson(req);
      const sub = body.subscription as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } } | undefined;
      if (
        !sub ||
        typeof sub.endpoint !== "string" ||
        !sub.endpoint.startsWith("https://") ||
        typeof sub.keys?.p256dh !== "string" ||
        typeof sub.keys?.auth !== "string"
      ) {
        throw new HttpError(400, "invalid subscription");
      }
      store.addPushSubscription(
        { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } } as { endpoint: string },
        new Date().toISOString(),
      );
      return json(res, 201, { ok: true });
    }

    if (path === "/api/push/unsubscribe" && method === "POST") {
      const body = await readJson(req);
      if (typeof body.endpoint !== "string") throw new HttpError(400, "invalid endpoint");
      store.removePushSubscription(body.endpoint);
      return json(res, 200, { ok: true });
    }

    if (path === "/api/memory" && method === "GET") {
      return json(res, 200, {
        facts: store.listFacts("active").map((f) => ({
          id: f.id,
          category: f.category,
          subject: f.subject,
          value: f.value,
          confidence: f.confidence,
        })),
        people: store.listPeople().map((p) => ({
          id: p.id,
          name: p.name,
          relation: p.relation,
          notes: p.notes,
          mentions: p.mentionCount,
          trusted: p.trusted,
        })),
        commitments: store.listCommitments("open").map((c) => ({ id: c.id, text: c.text, dueAt: c.dueAt })),
      });
    }

    const del = /^\/api\/(memory\/facts|memory\/people|scheduled)\/(\d+)$/.exec(path);
    if (del && method === "DELETE") {
      const id = Number(del[2]);
      let ok = false;
      if (del[1] === "memory/facts") ok = store.forgetFact(id);
      else if (del[1] === "memory/people") ok = store.forgetPerson(id);
      else {
        const a = store.getAction(id);
        if (a && a.status === "pending") {
          store.finishAction(id, "cancelled", new Date().toISOString());
          ok = true;
        }
      }
      if (!ok) throw new HttpError(404, "not found");
      return json(res, 200, { ok: true });
    }

    if (path === "/api/scheduled" && method === "GET") {
      return json(res, 200, {
        items: store
          .listPendingActions()
          .filter((a) => a.kind !== "reply")
          .map((a) => ({
            id: a.id,
            kind: a.kind,
            dueAt: a.dueAt,
            recurrence: a.recurrence,
            intent: a.intent,
            reason: a.reason,
            createdBy: a.createdBy,
          })),
      });
    }

    if (path === "/api/passkey/register/options" && method === "POST") {
      if (!passkeys) throw new HttpError(404, "passkeys are not configured (PULSE_PUBLIC_ORIGIN)");
      return json(res, 200, { options: await passkeys.registrationOptions() });
    }

    if (path === "/api/passkey/register" && method === "POST") {
      if (!passkeys) throw new HttpError(404, "passkeys are not configured (PULSE_PUBLIC_ORIGIN)");
      const body = await readJson(req);
      if (!(await passkeys.verifyRegistration(body.credential))) throw new HttpError(400, "passkey not accepted");
      return json(res, 201, { ok: true });
    }

    if (path === "/api/passkeys" && method === "GET") {
      return json(res, 200, {
        passkeys: store.listPasskeys().map((p) => ({ id: p.id, createdAt: p.createdAt, lastUsedAt: p.lastUsedAt })),
      });
    }

    const passkeyDel = /^\/api\/passkeys\/(\d+)$/.exec(path);
    if (passkeyDel && method === "DELETE") {
      if (!store.deletePasskey(Number(passkeyDel[1]))) throw new HttpError(404, "not found");
      return json(res, 200, { ok: true });
    }

    if (path === "/api/log" && method === "GET") {
      return json(res, 200, { entries: store.recentLog(100) });
    }

    throw new HttpError(404, "not found");
  }

  async function serveStatic(res: ServerResponse, path: string, headOnly: boolean): Promise<void> {
    let rel = path === "/" ? "/index.html" : path;
    try {
      rel = decodeURIComponent(rel);
    } catch {
      throw new HttpError(400, "bad path");
    }
    if (rel.includes("\0")) throw new HttpError(400, "bad path");
    const root = normalize(cfg.frontendDir + sep);
    const file = normalize(join(cfg.frontendDir, rel));
    if (!file.startsWith(root)) throw new HttpError(404, "not found");
    let data: Buffer;
    try {
      data = await readFile(file);
    } catch {
      throw new HttpError(404, "not found");
    }
    const noCache = rel === "/sw.js" || rel === "/index.html";
    res.writeHead(200, {
      "Content-Type": MIME[extname(file).toLowerCase()] ?? "application/octet-stream",
      "Content-Length": data.length,
      "Cache-Control": noCache ? "no-cache" : "public, max-age=3600",
      ...SECURITY_HEADERS,
    });
    res.end(headOnly ? undefined : data);
  }

  return createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    route(req, res, url).catch((err: unknown) => {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (err instanceof HttpError) return json(res, err.status, { error: err.message });
      console.error("[api] unexpected error:", err instanceof Error ? err.message : err);
      return json(res, 500, { error: "internal error" });
    });
  });
}
