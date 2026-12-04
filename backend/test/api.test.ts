import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { createApi, LoginLimiter } from "../src/api/server.ts";
import type { CompleteResult } from "../src/llm/types.ts";
import { makeEnv, PASSWORD } from "./helpers.ts";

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
  return { env, api, login, base, close: async () => { await env.brain.idle(); server.close(); server.closeAllConnections(); env.cleanup(); } };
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
    assert.deepEqual(me.body, { authenticated: true, userName: "Sam" });
  } finally {
    await s.close();
  }
});

test("logging out revokes the session: a copy of the old cookie no longer works", async () => {
  const s = await start();
  try {
    const ok = await s.login();
    const stolen = (ok.res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const other = (await s.login()).res.headers.get("set-cookie")?.split(";")[0] ?? "";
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
