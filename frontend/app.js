// Pulse web app. No framework, no inline scripts; all text goes through textContent.

const STRINGS = {
  en: {
    password: "Password",
    signIn: "Sign in",
    placeholder: "Message",
    menu: "Menu",
    close: "Close",
    send: "Send",
    tabMemory: "Memory",
    tabScheduled: "Planned",
    tabSettings: "Settings",
    facts: "What I know",
    people: "People",
    commitments: "Open commitments",
    nothing: "Nothing yet.",
    forget: "Forget",
    cancel: "Cancel",
    mentions: "mentioned",
    invalid: "Wrong password.",
    locked: "Too many attempts. Try again later.",
    network: "Connection problem.",
    notifications: "Notifications",
    enableNotifications: "Enable notifications",
    disableNotifications: "Disable notifications",
    notificationsOn: "Notifications are on for this device.",
    notificationsOff: "Notifications are off for this device.",
    notificationsUnavailable: "Notifications are not available here (they need HTTPS and a supported browser).",
    notificationsDenied: "Permission refused in the browser settings.",
    notificationsNoKey: "The server has no push keys configured.",
    signOut: "Sign out",
    session: "Session",
    privacyNote: "Everything shown here is stored encrypted on the server. Ask to forget anything, or delete it here.",
  },
  fr: {
    password: "Mot de passe",
    signIn: "Se connecter",
    placeholder: "Message",
    menu: "Menu",
    close: "Fermer",
    send: "Envoyer",
    tabMemory: "Mémoire",
    tabScheduled: "Prévu",
    tabSettings: "Réglages",
    facts: "Ce que je sais",
    people: "Personnes",
    commitments: "Engagements en cours",
    nothing: "Rien pour l'instant.",
    forget: "Oublier",
    cancel: "Annuler",
    mentions: "cité",
    invalid: "Mot de passe incorrect.",
    locked: "Trop d'essais. Réessaie plus tard.",
    network: "Problème de connexion.",
    notifications: "Notifications",
    enableNotifications: "Activer les notifications",
    disableNotifications: "Désactiver les notifications",
    notificationsOn: "Les notifications sont activées sur cet appareil.",
    notificationsOff: "Les notifications sont désactivées sur cet appareil.",
    notificationsUnavailable: "Notifications indisponibles ici (HTTPS et navigateur compatible requis).",
    notificationsDenied: "Autorisation refusée dans les réglages du navigateur.",
    notificationsNoKey: "Le serveur n'a pas de clés push configurées.",
    signOut: "Se déconnecter",
    session: "Session",
    privacyNote: "Tout ce qui est affiché ici est stocké chiffré sur le serveur. Demande d'oublier ou supprime directement ici.",
  },
};

const lang = (navigator.language || "en").toLowerCase().startsWith("fr") ? "fr" : "en";
const t = (key) => STRINGS[lang][key] ?? STRINGS.en[key] ?? key;
document.documentElement.lang = lang;

const $ = (selector) => document.querySelector(selector);
const timeFormat = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
const dayFormat = new Intl.DateTimeFormat(undefined, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

for (const el of document.querySelectorAll("[data-i18n]")) el.textContent = t(el.dataset.i18n);
for (const el of document.querySelectorAll("[data-i18n-placeholder]")) el.placeholder = t(el.dataset.i18nPlaceholder);
for (const el of document.querySelectorAll("[data-i18n-aria]")) el.setAttribute("aria-label", t(el.dataset.i18nAria));

let lastId = 0;
let poller = null;
let sending = false;

async function api(path, options = {}) {
  const res = await fetch(path, {
    credentials: "same-origin",
    ...options,
    headers: { ...(options.body ? { "Content-Type": "application/json" } : {}), ...(options.headers || {}) },
  });
  if (res.status === 401 && path !== "/api/login") {
    showLogin();
    throw new Error("unauthenticated");
  }
  let body = {};
  try {
    body = await res.json();
  } catch {
    // empty body
  }
  return { status: res.status, ok: res.ok, body };
}

// ---- screens ---------------------------------------------------------------

function showLogin() {
  stopPolling();
  $("#chat").hidden = true;
  $("#panel").hidden = true;
  $("#login").hidden = false;
  $("#login-password").focus();
}

async function showChat() {
  $("#login").hidden = true;
  $("#chat").hidden = false;
  $("#messages").replaceChildren();
  lastId = 0;
  await loadMessages();
  startPolling();
  scrollToEnd(true);
}

$("#login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const error = $("#login-error");
  error.textContent = "";
  try {
    const res = await api("/api/login", { method: "POST", body: JSON.stringify({ password: $("#login-password").value }) });
    if (res.ok) {
      $("#login-password").value = "";
      await showChat();
    } else {
      error.textContent = res.status === 429 ? t("locked") : t("invalid");
    }
  } catch {
    error.textContent = t("network");
  }
});

// ---- chat ------------------------------------------------------------------

function appendMessage(m, previous) {
  const box = $("#messages");
  const el = document.createElement("div");
  el.className = `msg ${m.role}`;
  if (!previous || previous.role !== m.role) el.classList.add("first");
  const text = document.createElement("span");
  text.textContent = m.text;
  const time = document.createElement("time");
  const date = new Date(m.createdAt);
  time.dateTime = m.createdAt;
  time.textContent = Date.now() - date.getTime() > 12 * 3600 * 1000 ? dayFormat.format(date) : timeFormat.format(date);
  el.append(text, time);
  box.append(el);
}

let previousMessage = null;

async function loadMessages() {
  const res = await api(lastId ? `/api/messages?after=${lastId}` : "/api/messages");
  if (!res.ok) return false;
  const list = res.body.messages || [];
  if (list.length === 0) return false;
  const box = $("#messages");
  const nearEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  for (const m of list) {
    appendMessage(m, previousMessage);
    previousMessage = m;
    lastId = Math.max(lastId, m.id);
  }
  if (nearEnd) scrollToEnd();
  return true;
}

function scrollToEnd() {
  const box = $("#messages");
  box.scrollTop = box.scrollHeight;
}

function startPolling() {
  stopPolling();
  poller = setInterval(() => {
    if (document.hidden || $("#chat").hidden) return;
    loadMessages().catch(() => {});
  }, 3000);
}

function stopPolling() {
  if (poller) clearInterval(poller);
  poller = null;
}

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && !$("#chat").hidden) loadMessages().catch(() => {});
});

// The service worker skips the notification while the app is on screen and tells us instead.
navigator.serviceWorker?.addEventListener("message", (event) => {
  if (event.data?.type === "pulse:new-message" && !$("#chat").hidden) loadMessages().catch(() => {});
});

const input = $("#input");
input.addEventListener("input", () => {
  input.style.height = "auto";
  input.style.height = `${Math.min(input.scrollHeight, 140)}px`;
});
input.addEventListener("keydown", (event) => {
  const desktop = window.matchMedia("(pointer: fine)").matches;
  if (event.key === "Enter" && !event.shiftKey && desktop) {
    event.preventDefault();
    $("#composer").requestSubmit();
  }
});

$("#composer").addEventListener("submit", async (event) => {
  event.preventDefault();
  const text = input.value.trim();
  if (!text || sending) return;
  sending = true;
  try {
    const res = await api("/api/messages", { method: "POST", body: JSON.stringify({ text }) });
    if (res.ok) {
      input.value = "";
      input.style.height = "auto";
      await loadMessages();
      scrollToEnd();
    }
  } catch {
    // keep the text so it can be sent again
  } finally {
    sending = false;
    input.focus();
  }
});

// ---- panel -----------------------------------------------------------------

let currentTab = "memory";

$("#open-panel").addEventListener("click", () => {
  $("#panel").hidden = false;
  openTab(currentTab);
});
$("#close-panel").addEventListener("click", () => {
  $("#panel").hidden = true;
});
for (const button of document.querySelectorAll("#panel nav button")) {
  button.addEventListener("click", () => openTab(button.dataset.tab));
}

function openTab(tab) {
  currentTab = tab;
  for (const button of document.querySelectorAll("#panel nav button")) {
    button.classList.toggle("active", button.dataset.tab === tab);
  }
  const body = $("#panel-body");
  body.replaceChildren();
  const render = { memory: renderMemory, scheduled: renderScheduled, settings: renderSettings }[tab];
  render(body).catch(() => {});
}

function section(body, title) {
  const h = document.createElement("h3");
  h.textContent = title;
  const ul = document.createElement("ul");
  body.append(h, ul);
  return ul;
}

function row(ul, title, detail, onDelete, label) {
  const li = document.createElement("li");
  const info = document.createElement("div");
  const main = document.createElement("span");
  main.textContent = title;
  info.append(main);
  if (detail) {
    const small = document.createElement("small");
    small.textContent = detail;
    info.append(small);
  }
  li.append(info);
  if (onDelete) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "danger";
    button.textContent = label;
    button.addEventListener("click", async () => {
      button.disabled = true;
      await onDelete();
      openTab(currentTab);
    });
    li.append(button);
  }
  ul.append(li);
}

function empty(ul) {
  const li = document.createElement("li");
  li.className = "hint";
  li.textContent = t("nothing");
  ul.append(li);
}

async function renderMemory(body) {
  const { body: data } = await api("/api/memory");
  const facts = section(body, t("facts"));
  if (!data.facts?.length) empty(facts);
  for (const f of data.facts || []) {
    row(facts, `${f.subject}: ${f.value}`, f.category, () => api(`/api/memory/facts/${f.id}`, { method: "DELETE" }), t("forget"));
  }
  const people = section(body, t("people"));
  if (!data.people?.length) empty(people);
  for (const p of data.people || []) {
    const detail = [p.relation, `${t("mentions")} ${p.mentions}×`, p.notes].filter(Boolean).join(" · ");
    row(people, p.name, detail, () => api(`/api/memory/people/${p.id}`, { method: "DELETE" }), t("forget"));
  }
  const commitments = section(body, t("commitments"));
  if (!data.commitments?.length) empty(commitments);
  for (const c of data.commitments || []) {
    row(commitments, c.text, c.dueAt ? dayFormat.format(new Date(c.dueAt)) : "");
  }
  const note = document.createElement("p");
  note.className = "hint";
  note.textContent = t("privacyNote");
  body.append(note);
}

async function renderScheduled(body) {
  const { body: data } = await api("/api/scheduled");
  const ul = section(body, t("tabScheduled"));
  if (!data.items?.length) empty(ul);
  for (const item of data.items || []) {
    const detail = [dayFormat.format(new Date(item.dueAt)), item.recurrence, item.createdBy].filter(Boolean).join(" · ");
    row(ul, item.intent, detail, () => api(`/api/scheduled/${item.id}`, { method: "DELETE" }), t("cancel"));
  }
}

// ---- settings and push -----------------------------------------------------

function urlBase64ToUint8Array(base64) {
  const padding = "=".repeat((4 - (base64.length % 4)) % 4);
  const raw = atob((base64 + padding).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

async function currentSubscription() {
  if (!("serviceWorker" in navigator) || !("PushManager" in window)) return null;
  const registration = await navigator.serviceWorker.ready;
  return registration.pushManager.getSubscription();
}

async function renderSettings(body) {
  const ul = section(body, t("notifications"));
  const li = document.createElement("li");
  const info = document.createElement("span");
  const button = document.createElement("button");
  button.type = "button";
  li.append(info, button);
  ul.append(li);

  const supported = "serviceWorker" in navigator && "PushManager" in window && window.isSecureContext;
  if (!supported) {
    info.textContent = t("notificationsUnavailable");
    button.hidden = true;
  } else {
    const existing = await currentSubscription();
    info.textContent = existing ? t("notificationsOn") : t("notificationsOff");
    button.textContent = existing ? t("disableNotifications") : t("enableNotifications");
    button.addEventListener("click", async () => {
      button.disabled = true;
      try {
        if (existing) {
          await api("/api/push/unsubscribe", { method: "POST", body: JSON.stringify({ endpoint: existing.endpoint }) });
          await existing.unsubscribe();
        } else {
          const permission = await Notification.requestPermission();
          if (permission !== "granted") {
            info.textContent = t("notificationsDenied");
            return;
          }
          const { body: key } = await api("/api/push/key");
          if (!key.publicKey) {
            info.textContent = t("notificationsNoKey");
            return;
          }
          const registration = await navigator.serviceWorker.ready;
          const subscription = await registration.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: urlBase64ToUint8Array(key.publicKey),
          });
          await api("/api/push/subscribe", { method: "POST", body: JSON.stringify({ subscription: subscription.toJSON() }) });
        }
      } finally {
        openTab("settings");
      }
    });
  }

  const session = section(body, t("session"));
  const out = document.createElement("li");
  const signOut = document.createElement("button");
  signOut.type = "button";
  signOut.textContent = t("signOut");
  signOut.addEventListener("click", async () => {
    await api("/api/logout", { method: "POST" });
    showLogin();
  });
  out.append(signOut);
  session.append(out);
}

// ---- start -----------------------------------------------------------------

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch(() => {});
}

(async () => {
  try {
    const { body } = await api("/api/me");
    if (body.authenticated) await showChat();
    else showLogin();
  } catch {
    showLogin();
  }
})();
