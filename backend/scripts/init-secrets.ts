/**
 * Generates the secrets file: encryption key, session secret and web-push (VAPID) keys.
 * Usage: node scripts/init-secrets.ts [path]   (default: ./secrets.env, created with mode 600)
 * The file is never overwritten. Keep a copy of the encryption key somewhere safe and offline:
 * without it the database cannot be read.
 */
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { generateVAPIDKeys } from "web-push";
import { generateKeyBase64 } from "../src/db/crypto.ts";

const target = resolve(process.argv[2] ?? "./secrets.env");
const vapid = generateVAPIDKeys();

const content = `# Pulse secrets. Never commit this file. Keep it readable only by the service user (chmod 600).
PULSE_ENCRYPTION_KEY=${generateKeyBase64()}
PULSE_SESSION_SECRET=${randomBytes(32).toString("base64")}
PULSE_VAPID_PUBLIC_KEY=${vapid.publicKey}
PULSE_VAPID_PRIVATE_KEY=${vapid.privateKey}
# Set with: npm run set-password
PULSE_PASSWORD_HASH=
# Dedicated API key for this project (server side only)
ANTHROPIC_API_KEY=
`;

try {
  writeFileSync(target, content, { flag: "wx", mode: 0o600 });
} catch (err) {
  if ((err as NodeJS.ErrnoException).code === "EEXIST") {
    console.error(`Refusing to overwrite ${target}. Delete it first if you really want new keys (the old database would become unreadable).`);
    process.exit(1);
  }
  throw err;
}
console.log(`Secrets written to ${target}`);
console.log("Next: set PULSE_SECRETS_FILE to this path, run 'npm run set-password', and add your ANTHROPIC_API_KEY.");
console.log("Back up PULSE_ENCRYPTION_KEY offline: without it the data cannot be decrypted.");
