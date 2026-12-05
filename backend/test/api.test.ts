import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { createApi, LoginLimiter } from "../src/api/server.ts";
import type { CompleteResult } from "../src/llm/types.ts";
import { makeEnv, PASSWORD } from "./helpers.ts";
import { SoftAuthenticator } from "./soft-authenticator.ts";

const text = (t: string): CompleteResult => ({ text: t, toolCalls: [], stopReason: "end_turn" });

async function start(overrides: Record<string, string> = {}) {
  const env = makeEnv(overrides);
  env.llm.setStructured(() => ({
    needs_answer: true, answers_your_question: false, urgent: false, distress: false, acknowledgement_only: false,
    fact_ops: [], people: [], mood: null, episode: null, write: false, intent: "", why: "",
  }));
  env.llm.setComplete(() => text("hello from pulse"));
  const server = createApi({ cfg: env.cfg, store: env.store, brain: env.brain });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  let cookie = "";
  const api = async (path: string, init: RequestInit = {}) => {
    const res = await fetch(base + path, {
      ...init,
      headers: { ...(init.body ? { "Content-Type": "application/json" } : {}), ...(cookie ? { Cookie: cookie } : {}), ...(init.headers as Record<string, string> | undefined) },
    });
    const raw = await res.text();
    let body: Record<string, unknown> = {};
    try { body = JSON.parse(raw) as Record<string, unknown>; } catch { /* not JSON */ }
    return { res, body, raw };
  };
  const login = async (password = PASSWORD) => {
    const r = await api("/api/login", { method: "POST", body: JSON.stringify({ password }) });
    const set = r.res.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0] ?? "";
    return r;
  };
  const adoptCookie = (res: Response) => {
    const set = res.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0] ?? "";
  };
  const dropCookie = () => { cookie = ""; };
  return { env, api, login, adoptCookie, dropCookie, base, close: async () => { await env.brain.idle(); server.close(); server.closeAllConnections(); env.cleanup(); } };
}

test("everything except health, login and me needs a session", async () => {
  const s = await start();
  try {
    assert.equal((await s.api("/api/health")).res.status, 200);
    for (const p of ["/api/messages", "/api/memory", "/api/scheduled", "/api/log", "/api/push/key"]) {
      assert.equal((await s.api(p)).res.status, 401, p);
    }
    assert.equal((await s.api("/api/me")).body.authenticated, false);
    assert.equal((await s.api("/api/messages", { method: "POST", body: JSON.stringify({ text: "hi" }) })).res.status, 401);
  } finally {
    await s.close();
  }
});

test("login sets a hardened cookie; wrong passwords are refused", async () => {
  const s = await start({ PULSE_SECURE_COOKIES: "true" });
  try {
    assert.equal((await s.login("wrong password!!")).res.status, 401);
    const ok = await s.login();
    assert.equal(ok.res.status, 200);
    const cookie = ok.res.headers.get("set-cookie") ?? "";
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Strict/);
    assert.match(cookie, /Secure/);
    const me = await s.api("/api/me");
    assert.deepEqual(me.body, {
      authenticated: true,
      locked: false,
      passkeys: { available: false, registered: false },
      lockSeconds: 0,
      userName: "Sam",
    });
  } finally {
    await s.close();
  }
});

test("logging out revokes the session: a copy of the old cookie no longer works", async () => {
  const s = await start();
  try {
    const ok = await s.login();
    const stolen = (ok.res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    // A second device signs in on its own (without the first device's cookie).
    const second = await fetch(`${s.base}/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: PASSWORD }),
    });
    const other = second.headers.get("set-cookie")?.split(";")[0] ?? "";
    const withCookie = (c: string) => ({ headers: { Cookie: c } });
    assert.equal((await fetch(`${s.base}/api/messages`, withCookie(stolen))).status, 200);
    assert.equal((await fetch(`${s.base}/api/logout`, { method: "POST", ...withCookie(stolen) })).status, 200);
    assert.equal((await fetch(`${s.base}/api/messages`, withCookie(stolen))).status, 401);
    assert.equal((await fetch(`${s.base}/api/messages`, withCookie(other))).status, 200, "other devices stay logged in");
  } finally {
    await s.close();
  }
});

test("repeated wrong passwords lock the login, even with the right one afterwards", async () => {
  const s = await start();
  try {
    for (let i = 0; i < 5; i++) assert.equal((await s.login("nope nope nope")).res.status, 401);
    assert.equal((await s.login("nope nope nope")).res.status, 429);
    assert.equal((await s.login()).res.status, 429);
  } finally {
    await s.close();
  }
});

test("the limiter forgets old failures", () => {
  const l = new LoginLimiter(2, 1000);
  l.recordFailure("a", 0);
  l.recordFailure("a", 10);
  assert.equal(l.isBlocked("a", 20), true);
  assert.equal(l.isBlocked("a", 2000), false);
  assert.equal(l.isBlocked("b", 20), false);
});

test("chat: posting a message triggers a reply that can be read back", async () => {
  const s = await start();
  try {
    await s.login();
    const post = await s.api("/api/messages", { method: "POST", body: JSON.stringify({ text: "  hello  " }) });
    assert.equal(post.res.status, 201);
    for (let i = 0; i < 50 && s.env.store.listMessages().length < 2; i++) await new Promise((r) => setTimeout(r, 20));
    const list = await s.api("/api/messages");
    const msgs = list.body.messages as { id: number; role: string; text: string }[];
    assert.deepEqual(msgs.map((m) => [m.role, m.text]), [["user", "hello"], ["pulse", "hello from pulse"]]);
    const after = await s.api(`/api/messages?after=${msgs[0]?.id}`);
    assert.equal((after.body.messages as unknown[]).length, 1);
  } finally {
    await s.close();
  }
});

test("input validation", async () => {
  const s = await start();
  try {
    await s.login();
    assert.equal((await s.api("/api/messages", { method: "POST", body: JSON.stringify({ text: "   " }) })).res.status, 400);
    assert.equal((await s.api("/api/messages", { method: "POST", body: JSON.stringify({ text: "x".repeat(5000) }) })).res.status, 413);
    assert.equal((await s.api("/api/messages", { method: "POST", body: "{not json" })).res.status, 400);
    assert.equal((await s.api("/api/push/subscribe", { method: "POST", body: JSON.stringify({ subscription: { endpoint: "http://insecure" } }) })).res.status, 400);
    assert.equal((await s.api("/api/nothing")).res.status, 404);
  } finally {
    await s.close();
  }
});

test("a request coming from another origin is refused", async () => {
  const s = await start();
  try {
    await s.login();
    const r = await s.api("/api/messages", { method: "POST", body: JSON.stringify({ text: "hi" }), headers: { Origin: "https://evil.example" } });
    assert.equal(r.res.status, 403);
    assert.equal(s.env.store.listMessages().length, 0);
  } finally {
    await s.close();
  }
});

test("transparency: read and delete what Pulse knows, cancel scheduled items", async () => {
  const s = await start();
  try {
    await s.login();
    const f = s.env.store.addFact({ category: "other", subject: "colour", value: "green", at: "2026-03-10T12:00:00Z" });
    const p = s.env.store.upsertPerson({ name: "Ada", relation: "friend" }, "2026-03-10T12:00:00Z").id;
    const a = s.env.store.addAction({ kind: "reminder", dueAt: "2030-01-01T00:00:00Z", intent: "x", createdBy: "user", at: "2026-03-10T12:00:00Z" });
    const mem = await s.api("/api/memory");
    assert.equal((mem.body.facts as unknown[]).length, 1);
    assert.equal((mem.body.people as unknown[]).length, 1);
    assert.equal(((await s.api("/api/scheduled")).body.items as unknown[]).length, 1);
    assert.equal((await s.api(`/api/memory/facts/${f}`, { method: "DELETE" })).res.status, 200);
    assert.equal((await s.api(`/api/memory/people/${p}`, { method: "DELETE" })).res.status, 200);
    assert.equal((await s.api(`/api/scheduled/${a}`, { method: "DELETE" })).res.status, 200);
    assert.equal((await s.api(`/api/memory/facts/${f}`, { method: "DELETE" })).res.status, 404);
    assert.equal(s.env.store.listFacts("all").length, 0);
    assert.equal(s.env.store.countPendingActions(), 0);
  } finally {
    await s.close();
  }
});

test("static files are served with security headers and cannot escape the frontend folder", async () => {
  const s = await start();
  try {
    const index = await s.api("/");
    assert.equal(index.res.status, 200);
    assert.match(index.res.headers.get("content-security-policy") ?? "", /default-src 'self'/);
    assert.equal(index.res.headers.get("x-content-type-options"), "nosniff");
    for (const p of ["/../package.json", "/..%2f..%2fbackend%2fpackage.json", "/%2e%2e/%2e%2e/CLAUDE.md", "/nope.js"]) {
      const r = await s.api(p);
      assert.ok(r.res.status === 404 || r.res.status === 400, `${p} -> ${r.res.status}`);
    }
  } finally {
    await s.close();
  }
});

// ---- passkeys and idle lock ---------------------------------------------------

const ORIGIN = "https://pulse.test";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function registerPasskey(s: Awaited<ReturnType<typeof start>>, device: SoftAuthenticator) {
  const opt = await s.api("/api/passkey/register/options", { method: "POST" });
  assert.equal(opt.res.status, 200);
  const options = opt.body.options as { challenge: string; rp: { id: string }; authenticatorSelection: { userVerification: string } };
  assert.equal(options.rp.id, "pulse.test");
  assert.equal(options.authenticatorSelection.userVerification, "required");
  return s.api("/api/passkey/register", { method: "POST", body: JSON.stringify({ credential: device.register(options) }) });
}

async function passkeyLogin(s: Awaited<ReturnType<typeof start>>, device: SoftAuthenticator, opts: { origin?: string; userVerified?: boolean } = {}) {
  const opt = await s.api("/api/passkey/login/options", { method: "POST" });
  assert.equal(opt.res.status, 200);
  const credential = device.authenticate(opt.body.options as { challenge: string }, opts);
  const res = await s.api("/api/passkey/login", { method: "POST", body: JSON.stringify({ credential }) });
  return { res, credential };
}

test("passkeys: registering needs a session; then the fingerprint signs in without the password", async () => {
  const s = await start({ PULSE_PUBLIC_ORIGIN: ORIGIN });
  const phone = new SoftAuthenticator(ORIGIN);
  try {
    assert.equal((await s.api("/api/passkey/register/options", { method: "POST" })).res.status, 401);
    assert.equal((await s.api("/api/passkey/login/options", { method: "POST" })).res.status, 404, "nothing registered yet");

    await s.login();
    assert.equal((await registerPasskey(s, phone)).res.status, 201);
    const me = await s.api("/api/me");
    assert.deepEqual(me.body.passkeys, { available: true, registered: true });
    assert.equal(me.body.lockSeconds, 60);
    const stored = s.env.store.listPasskeys();
    assert.equal(stored.length, 1);
    assert.equal(stored[0]?.counter, 0);

    s.dropCookie();
    const { res } = await passkeyLogin(s, phone);
    assert.equal(res.res.status, 200);
    assert.match(res.res.headers.get("set-cookie") ?? "", /HttpOnly/);
    s.adoptCookie(res.res);
    assert.equal((await s.api("/api/messages")).res.status, 200);
    assert.equal(s.env.store.listPasskeys()[0]?.counter, 1, "the signature counter is tracked");
    assert.equal((await s.api("/api/passkeys")).body.passkeys instanceof Array, true);
  } finally {
    await s.close();
  }
});

test("passkeys: replayed, foreign-origin, unverified or unknown answers are refused", async () => {
  const s = await start({ PULSE_PUBLIC_ORIGIN: ORIGIN });
  const phone = new SoftAuthenticator(ORIGIN);
  try {
    await s.login();
    assert.equal((await registerPasskey(s, phone)).res.status, 201);
    s.dropCookie();

    const first = await passkeyLogin(s, phone);
    assert.equal(first.res.res.status, 200);
    const replay = await s.api("/api/passkey/login", { method: "POST", body: JSON.stringify({ credential: first.credential }) });
    assert.equal(replay.res.status, 401, "a challenge works once");

    assert.equal((await passkeyLogin(s, phone, { origin: "https://evil.test" })).res.res.status, 401);
    assert.equal((await passkeyLogin(s, phone, { userVerified: false })).res.res.status, 401, "the fingerprint check is required");
    assert.equal((await passkeyLogin(s, new SoftAuthenticator(ORIGIN))).res.res.status, 401, "unknown device");
    const garbage = await s.api("/api/passkey/login", { method: "POST", body: JSON.stringify({ credential: { id: "x" } }) });
    assert.equal(garbage.res.status, 401);
  } finally {
    await s.close();
  }
});

test("passkeys: a registration answer for another site is refused", async () => {
  const s = await start({ PULSE_PUBLIC_ORIGIN: ORIGIN });
  try {
    await s.login();
    const opt = await s.api("/api/passkey/register/options", { method: "POST" });
    const credential = new SoftAuthenticator("https://evil.test").register(opt.body.options as { challenge: string });
    assert.equal((await s.api("/api/passkey/register", { method: "POST", body: JSON.stringify({ credential }) })).res.status, 400);
    assert.equal(s.env.store.hasPasskeys(), false);
  } finally {
    await s.close();
  }
});

test("idle lock: with a passkey the session locks after the idle delay and opens again with it", async () => {
  const s = await start({ PULSE_PUBLIC_ORIGIN: ORIGIN, PULSE_LOCK_MINUTES: "0.004" }); // 240 ms
  const phone = new SoftAuthenticator(ORIGIN);
  try {
    await s.login();
    assert.equal((await registerPasskey(s, phone)).res.status, 201);
    for (let i = 0; i < 3; i++) {
      await sleep(120);
      assert.equal((await s.api("/api/messages")).res.status, 200, "activity keeps it open");
    }
    await sleep(400);
    const locked = await s.api("/api/messages");
    assert.equal(locked.res.status, 401);
    assert.equal(locked.body.error, "locked");
    const me = await s.api("/api/me");
    assert.equal(me.body.authenticated, false);
    assert.equal(me.body.locked, true);
    assert.equal(me.body.userName, undefined);

    const { res } = await passkeyLogin(s, phone);
    assert.equal(res.res.status, 200);
    s.adoptCookie(res.res);
    assert.equal((await s.api("/api/messages")).res.status, 200);
  } finally {
    await s.close();
  }
});

test("idle lock: never applies without a registered passkey, and stops when the last one is removed", async () => {
  const s = await start({ PULSE_PUBLIC_ORIGIN: ORIGIN, PULSE_LOCK_MINUTES: "0.002" }); // 120 ms
  const phone = new SoftAuthenticator(ORIGIN);
  try {
    await s.login();
    await sleep(250);
    assert.equal((await s.api("/api/messages")).res.status, 200);
    assert.equal((await registerPasskey(s, phone)).res.status, 201);
    const [key] = (await s.api("/api/passkeys")).body.passkeys as { id: number }[];
    assert.equal((await s.api(`/api/passkeys/${key?.id}`, { method: "DELETE" })).res.status, 200);
    await sleep(250);
    assert.equal((await s.api("/api/messages")).res.status, 200);
  } finally {
    await s.close();
  }
});

test("passkeys are off without a public origin", async () => {
  const s = await start();
  try {
    await s.login();
    assert.equal((await s.api("/api/passkey/register/options", { method: "POST" })).res.status, 404);
    assert.equal((await s.api("/api/passkey/login/options", { method: "POST" })).res.status, 404);
  } finally {
    await s.close();
  }
});

test("messages carry their tick status, and recent receipts come with every poll", async () => {
  const s = await start();
  try {
    await s.login();
    const id = s.env.brain.receive("hello");
    const first = await s.api("/api/messages");
    const mine = (first.body.messages as { id: number; status?: string; role: string }[]).find((m) => m.id === id);
    assert.equal(mine?.status, "delivered");
    s.env.store.markReadUpTo(id, new Date().toISOString());
    const poll = await s.api(`/api/messages?after=${id}`);
    assert.deepEqual(poll.body.messages, []);
    assert.deepEqual((poll.body.receipts as { id: number; status: string }[]).find((r) => r.id === id), { id, status: "read" });
  } finally {
    await s.close();
  }
});

test("files: photos, PDF and text are accepted by their content, stored encrypted and linked to one message", async () => {
  const s = await start();
  try {
    assert.equal((await s.api("/api/attachments", { method: "POST", body: "x" })).res.status, 401);
    await s.login();
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 9, 9, 9]);
    const up = await s.api("/api/attachments", { method: "POST", body: jpeg, headers: { "Content-Type": "image/jpeg", "X-File-Name": encodeURIComponent("plage été.jpg") } });
    assert.equal(up.res.status, 201);
    assert.equal(up.body.kind, "image");
    const fake = await s.api("/api/attachments", { method: "POST", body: new Uint8Array([0x4d, 0x5a, 0, 0]), headers: { "Content-Type": "image/png" } });
    assert.equal(fake.res.status, 415, "an executable renamed .png is refused");
    const pdf = await s.api("/api/attachments", { method: "POST", body: "%PDF-1.7 hello", headers: { "Content-Type": "application/pdf" } });
    assert.equal(pdf.body.kind, "pdf");
    const raw = s.env.store.db.prepare("SELECT data, name FROM attachments WHERE id = ?").get(up.body.id as number) as { data: Uint8Array; name: string };
    assert.ok(!Buffer.from(raw.data).includes(Buffer.from([9, 9, 9])) && raw.name.startsWith("enc1:"), "bytes and name are encrypted");

    const sent = await s.api("/api/messages", { method: "POST", body: JSON.stringify({ text: "", attachments: [up.body.id] }) });
    assert.equal(sent.res.status, 201);
    const again = await s.api("/api/messages", { method: "POST", body: JSON.stringify({ text: "x", attachments: [up.body.id] }) });
    assert.equal(again.res.status, 400, "a file belongs to one message");
    await s.env.brain.idle();

    const list = await s.api("/api/messages");
    const withFile = (list.body.messages as { attachments?: { id: number; name: string }[] }[]).find((m) => m.attachments);
    assert.equal(withFile?.attachments?.[0]?.name, "plage été.jpg");
    assert.equal(typeof (list.body.presence as { online: boolean }).online, "boolean");

    const file = await fetch(`${s.base}/api/attachments/${up.body.id}`, { headers: { Cookie: (await s.login()).res.headers.get("set-cookie")?.split(";")[0] ?? "" } });
    assert.equal(file.headers.get("content-type"), "image/jpeg");
    assert.equal(file.headers.get("cache-control"), "no-store");
    assert.deepEqual(new Uint8Array(await file.arrayBuffer()), jpeg);
  } finally {
    await s.close();
  }
});
