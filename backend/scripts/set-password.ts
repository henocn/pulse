/**
 * Sets the login password: stores its scrypt hash in the secrets file.
 * Usage: node scripts/set-password.ts [path-to-secrets-file]
 * The password is read from a hidden prompt, or from PULSE_NEW_PASSWORD for automation.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { hashPassword } from "../src/db/crypto.ts";

const target = resolve(process.argv[2] ?? process.env.PULSE_SECRETS_FILE ?? "./secrets.env");

function readHidden(prompt: string): Promise<string> {
  return new Promise((done) => {
    const stdin = process.stdin;
    if (!stdin.isTTY) {
      const rl = createInterface({ input: stdin });
      rl.once("line", (line) => {
        rl.close();
        done(line);
      });
      return;
    }
    process.stdout.write(prompt);
    let value = "";
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    const onData = (ch: string): void => {
      for (const c of ch) {
        if (c === "\r" || c === "\n" || c === "\u0004") {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off("data", onData);
          process.stdout.write("\n");
          done(value);
          return;
        }
        if (c === "\u0003") process.exit(130);
        if (c === "\u007f" || c === "\b") value = value.slice(0, -1);
        else value += c;
      }
    };
    stdin.on("data", onData);
  });
}

let password = process.env.PULSE_NEW_PASSWORD ?? "";
if (!password) {
  password = await readHidden("New password (min 12 characters): ");
  if (process.stdin.isTTY) {
    const again = await readHidden("Repeat: ");
    if (again !== password) {
      console.error("Passwords do not match.");
      process.exit(1);
    }
  }
}
if (password.length < 12) {
  console.error("Password too short (minimum 12 characters).");
  process.exit(1);
}

const line = `PULSE_PASSWORD_HASH='${hashPassword(password)}'`;
let text: string;
try {
  text = readFileSync(target, "utf8");
} catch {
  console.error(`Cannot read ${target}. Run 'npm run init' first.`);
  process.exit(1);
}
const next = /^PULSE_PASSWORD_HASH=.*$/m.test(text)
  ? text.replace(/^PULSE_PASSWORD_HASH=.*$/m, () => line)
  : `${text.replace(/\n?$/, "\n")}${line}\n`;
writeFileSync(target, next, { mode: 0o600 });
console.log(`Password hash saved in ${target}`);
