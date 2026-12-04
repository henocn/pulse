import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import type { Store } from "../db/store.ts";

const CHALLENGE_TTL_MS = 5 * 60_000;
const MAX_PENDING_CHALLENGES = 20;
/** There is a single account, so every passkey belongs to the same fixed user handle. */
const USER_HANDLE = new TextEncoder().encode("pulse-owner");

type Purpose = "register" | "login";

/**
 * Passkeys (WebAuthn): the device checks the fingerprint (or its screen lock) and signs a
 * one-time challenge; the server only keeps public keys. Challenges live in memory and are single use.
 */
export class Passkeys {
  readonly #store: Store;
  readonly #origin: string;
  readonly #rpID: string;
  readonly #rpName: string;
  readonly #userName: string;
  readonly #challenges = new Map<string, { purpose: Purpose; expires: number }>();

  constructor(store: Store, opts: { origin: string; rpName: string; userName: string }) {
    this.#store = store;
    this.#origin = opts.origin;
    this.#rpID = new URL(opts.origin).hostname;
    this.#rpName = opts.rpName;
    this.#userName = opts.userName;
  }

  #remember(challenge: string, purpose: Purpose, now: number): void {
    for (const [c, v] of this.#challenges) if (v.expires <= now) this.#challenges.delete(c);
    while (this.#challenges.size >= MAX_PENDING_CHALLENGES) {
      const oldest = this.#challenges.keys().next().value;
      if (oldest === undefined) break;
      this.#challenges.delete(oldest);
    }
    this.#challenges.set(challenge, { purpose, expires: now + CHALLENGE_TTL_MS });
  }

  /** Accepts a challenge we issued for this purpose, once. */
  #consume(challenge: string, purpose: Purpose, now: number): boolean {
    const entry = this.#challenges.get(challenge);
    this.#challenges.delete(challenge);
    return entry !== undefined && entry.purpose === purpose && entry.expires > now;
  }

  async registrationOptions(now: number = Date.now()): Promise<PublicKeyCredentialCreationOptionsJSON> {
    const options = await generateRegistrationOptions({
      rpName: this.#rpName,
      rpID: this.#rpID,
      userName: this.#userName,
      userID: USER_HANDLE,
      attestationType: "none",
      timeout: 60_000,
      excludeCredentials: this.#store.listPasskeys().map((p) => ({ id: p.credentialId, transports: p.transports })),
      authenticatorSelection: { authenticatorAttachment: "platform", residentKey: "preferred", userVerification: "required" },
    });
    this.#remember(options.challenge, "register", now);
    return options;
  }

  async verifyRegistration(response: unknown, now: number = Date.now()): Promise<boolean> {
    if (!isCredential(response)) return false;
    try {
      const result = await verifyRegistrationResponse({
        response: response as unknown as RegistrationResponseJSON,
        expectedChallenge: (c) => this.#consume(c, "register", now),
        expectedOrigin: this.#origin,
        expectedRPID: this.#rpID,
        requireUserVerification: true,
      });
      if (!result.verified) return false;
      const { credential } = result.registrationInfo;
      if (this.#store.getPasskey(credential.id)) return true;
      this.#store.addPasskey(
        {
          credentialId: credential.id,
          publicKey: Buffer.from(credential.publicKey).toString("base64url"),
          counter: credential.counter,
          transports: credential.transports ?? [],
        },
        new Date(now).toISOString(),
      );
      return true;
    } catch {
      return false;
    }
  }

  /** Null when no passkey is registered. */
  async authenticationOptions(now: number = Date.now()): Promise<PublicKeyCredentialRequestOptionsJSON | null> {
    const keys = this.#store.listPasskeys();
    if (keys.length === 0) return null;
    const options = await generateAuthenticationOptions({
      rpID: this.#rpID,
      allowCredentials: keys.map((p) => ({ id: p.credentialId, transports: p.transports })),
      userVerification: "required",
      timeout: 60_000,
    });
    this.#remember(options.challenge, "login", now);
    return options;
  }

  async verifyAuthentication(response: unknown, now: number = Date.now()): Promise<boolean> {
    if (!isCredential(response)) return false;
    const key = this.#store.getPasskey(response.id);
    if (!key) return false;
    try {
      const result = await verifyAuthenticationResponse({
        response: response as unknown as AuthenticationResponseJSON,
        expectedChallenge: (c) => this.#consume(c, "login", now),
        expectedOrigin: this.#origin,
        expectedRPID: this.#rpID,
        credential: {
          id: key.credentialId,
          publicKey: new Uint8Array(Buffer.from(key.publicKey, "base64url")),
          counter: key.counter,
          transports: key.transports,
        },
        requireUserVerification: true,
      });
      if (!result.verified) return false;
      this.#store.touchPasskey(key.credentialId, result.authenticationInfo.newCounter, new Date(now).toISOString());
      return true;
    } catch {
      return false;
    }
  }
}

function isCredential(v: unknown): v is { id: string; response: object } {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return typeof o.id === "string" && o.id.length > 0 && o.id.length < 1024 && typeof o.response === "object" && o.response !== null;
}
