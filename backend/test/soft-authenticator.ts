import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { isoCBOR } from "@simplewebauthn/server/helpers";

const b64u = (b: Uint8Array): string => Buffer.from(b).toString("base64url");
const sha256 = (b: Uint8Array | string): Buffer => createHash("sha256").update(b).digest();

/**
 * A software passkey (ES256, "none" attestation) that answers WebAuthn challenges the way a phone
 * would after a fingerprint check. Test-only.
 */
export class SoftAuthenticator {
  readonly credentialId = randomBytes(32);
  readonly #privateKey: KeyObject;
  readonly #cosePublicKey: Uint8Array;
  #counter = 0;
  readonly origin: string;
  readonly rpID: string;

  constructor(origin: string) {
    this.origin = origin;
    this.rpID = new URL(origin).hostname;
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    this.#privateKey = privateKey;
    const jwk = publicKey.export({ format: "jwk" });
    this.#cosePublicKey = isoCBOR.encode(
      new Map<number, number | Uint8Array>([
        [1, 2], // kty: EC2
        [3, -7], // alg: ES256
        [-1, 1], // crv: P-256
        [-2, new Uint8Array(Buffer.from(jwk.x ?? "", "base64url"))],
        [-3, new Uint8Array(Buffer.from(jwk.y ?? "", "base64url"))],
      ]),
    );
  }

  #clientData(type: string, challenge: string, origin: string): Buffer {
    return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  }

  /** Answer to navigator.credentials.create(), in the JSON form browsers send. */
  register(options: { challenge: string }, origin: string = this.origin): Record<string, unknown> {
    const flags = Buffer.from([0x45]); // user present + user verified + attested credential data
    const authData = Buffer.concat([
      sha256(this.rpID),
      flags,
      Buffer.alloc(4), // sign count 0
      Buffer.alloc(16), // aaguid
      Buffer.from([0, this.credentialId.length]),
      this.credentialId,
      this.#cosePublicKey,
    ]);
    const attestationObject = isoCBOR.encode(
      new Map<string, unknown>([
        ["fmt", "none"],
        ["attStmt", new Map()],
        ["authData", new Uint8Array(authData)],
      ]) as never,
    );
    return {
      id: b64u(this.credentialId),
      rawId: b64u(this.credentialId),
      type: "public-key",
      response: {
        clientDataJSON: b64u(this.#clientData("webauthn.create", options.challenge, origin)),
        attestationObject: b64u(attestationObject),
        transports: ["internal"],
      },
      clientExtensionResults: {},
    };
  }

  /** Answer to navigator.credentials.get(). `userVerified: false` mimics a device that skipped the fingerprint. */
  authenticate(
    options: { challenge: string },
    opts: { origin?: string; userVerified?: boolean } = {},
  ): Record<string, unknown> {
    this.#counter++;
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(this.#counter);
    const authData = Buffer.concat([sha256(this.rpID), Buffer.from([opts.userVerified === false ? 0x01 : 0x05]), counter]);
    const clientData = this.#clientData("webauthn.get", options.challenge, opts.origin ?? this.origin);
    const signature = sign("sha256", Buffer.concat([authData, sha256(clientData)]), this.#privateKey);
    return {
      id: b64u(this.credentialId),
      rawId: b64u(this.credentialId),
      type: "public-key",
      response: {
        clientDataJSON: b64u(clientData),
        authenticatorData: b64u(authData),
        signature: b64u(signature),
      },
      clientExtensionResults: {},
    };
  }
}
