import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";

const PREFIX = "enc1:";

/**
 * Field-level AES-256-GCM. The `context` string (for example "messages.content")
 * is authenticated as additional data, so a ciphertext cannot be moved to
 * another column without detection.
 */
export class Cipher {
  readonly #key: Buffer;

  constructor(keyBase64: string) {
    const key = Buffer.from(keyBase64, "base64");
    if (key.length !== 32) throw new Error("PULSE_ENCRYPTION_KEY must be 32 bytes encoded as base64");
    this.#key = key;
  }

  encrypt(plain: string, context: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.#key, iv);
    cipher.setAAD(Buffer.from(context, "utf8"));
    const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
    return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64");
  }

  decrypt(token: string, context: string): string {
    if (!token.startsWith(PREFIX)) throw new Error("value is not encrypted with the expected format");
    const raw = Buffer.from(token.slice(PREFIX.length), "base64");
    if (raw.length < 28) throw new Error("ciphertext too short");
    const decipher = createDecipheriv("aes-256-gcm", this.#key, raw.subarray(0, 12));
    decipher.setAAD(Buffer.from(context, "utf8"));
    decipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
  }

  /** Binary variant for files: iv (12) | tag (16) | ciphertext, without base64 overhead. */
  encryptBytes(plain: Uint8Array, context: string): Buffer {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.#key, iv);
    cipher.setAAD(Buffer.from(context, "utf8"));
    const body = Buffer.concat([cipher.update(plain), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), body]);
  }

  decryptBytes(raw: Uint8Array, context: string): Buffer {
    const buf = Buffer.from(raw);
    if (buf.length < 28) throw new Error("ciphertext too short");
    const decipher = createDecipheriv("aes-256-gcm", this.#key, buf.subarray(0, 12));
    decipher.setAAD(Buffer.from(context, "utf8"));
    decipher.setAuthTag(buf.subarray(12, 28));
    return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]);
  }

  encryptNullable(plain: string | null | undefined, context: string): string | null {
    return plain === null || plain === undefined ? null : this.encrypt(plain, context);
  }

  decryptNullable(token: string | null | undefined, context: string): string | null {
    return token === null || token === undefined ? null : this.decrypt(token, context);
  }
}

export function generateKeyBase64(): string {
  return randomBytes(32).toString("base64");
}

const SCRYPT = { N: 32768, r: 8, p: 1, keylen: 32, maxmem: 64 * 1024 * 1024 };

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, SCRYPT.keylen, SCRYPT);
  return ["scrypt", SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString("base64"), hash.toString("base64")].join("$");
}

export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [, n, r, p, salt, hash] = parts as [string, string, string, string, string, string];
  const expected = Buffer.from(hash, "base64");
  const actual = scryptSync(password, Buffer.from(salt, "base64"), expected.length, {
    N: Number(n),
    r: Number(r),
    p: Number(p),
    maxmem: SCRYPT.maxmem,
  });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function b64url(buf: Buffer): string {
  return buf.toString("base64url");
}

export interface SessionClaims {
  /** Expiry, in seconds since the epoch. */
  exp: number;
  /** Random session id, so one session can be revoked ("log out") without touching the others. */
  sid: string;
}

/** Signed session token: base64url(payload).base64url(hmac). */
export function signSession(secret: string, ttlSeconds: number, nowMs: number = Date.now()): string {
  const claims: SessionClaims = { exp: Math.floor(nowMs / 1000) + ttlSeconds, sid: randomBytes(16).toString("base64url") };
  const payload = b64url(Buffer.from(JSON.stringify(claims)));
  const sig = b64url(createHmac("sha256", secret).update(payload).digest());
  return `${payload}.${sig}`;
}

/** Returns the claims of a valid, unexpired token, or null. Revocation is checked by the caller. */
export function readSession(secret: string, token: string, nowMs: number = Date.now()): SessionClaims | null {
  const [payload, sig] = token.split(".");
  if (!payload || !sig) return null;
  const expected = createHmac("sha256", secret).update(payload).digest();
  const given = Buffer.from(sig, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const { exp, sid } = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Partial<SessionClaims>;
    if (typeof exp !== "number" || typeof sid !== "string" || exp * 1000 <= nowMs) return null;
    return { exp, sid };
  } catch {
    return null;
  }
}

export function verifySession(secret: string, token: string, nowMs: number = Date.now()): boolean {
  return readSession(secret, token, nowMs) !== null;
}
