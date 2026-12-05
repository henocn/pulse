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
    unlockPasskey: "Unlock with fingerprint",
    today: "Today",
    yesterday: "Yesterday",
    status_sent: "Sent",
    status_delivered: "Delivered",
    status_read: "Read",
    passkeyFailed: "Fingerprint not accepted. Try again or use the password.",
    fingerprint: "Fingerprint",
    enablePasskey: "Enable fingerprint on this device",
    passkeyOn: "The app locks after {n} min without use and opens with your fingerprint.",
    passkeyOff: "Lock the app when you leave it: your fingerprint will open it again.",
    passkeyUnavailable: "Not available here (the server needs PULSE_PUBLIC_ORIGIN and the browser must support passkeys).",
    passkeyExists: "Already enabled on this device.",
    passkeyError: "Could not enable the fingerprint.",
    device: "Device",
    added: "added",
    remove: "Remove",
    attach: "Attach a photo or a file",
    online: "online",
    typing: "typing…",
    seenNow: "last seen just now",
    seenMinutes: "last seen {n} min ago",
    seenToday: "last seen today at {time}",
    seenYesterday: "last seen yesterday at {time}",
    seenOn: "last seen {day} at {time}",
    photo: "Photo",
    file: "File",
    uploading: "Sending…",
    uploadFailed: "Could not send this file (photos, PDF and plain text, 12 MB max).",
    removeFile: "Remove this file",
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
    unlockPasskey: "Déverrouiller avec l'empreinte",
    today: "Aujourd’hui",
    yesterday: "Hier",
    status_sent: "Envoyé",
    status_delivered: "Distribué",
    status_read: "Lu",
    passkeyFailed: "Empreinte refusée. Réessaie ou utilise le mot de passe.",
    fingerprint: "Empreinte",
    enablePasskey: "Activer l'empreinte sur cet appareil",
    passkeyOn: "L'appli se verrouille après {n} min sans utilisation et s'ouvre avec ton empreinte.",
    passkeyOff: "Verrouille l'appli quand tu la quittes : ton empreinte la rouvrira.",
    passkeyUnavailable: "Indisponible ici (le serveur doit avoir PULSE_PUBLIC_ORIGIN et le navigateur gérer les passkeys).",
    passkeyExists: "Déjà activée sur cet appareil.",
    passkeyError: "Impossible d'activer l'empreinte.",
    device: "Appareil",
    added: "ajouté le",
    remove: "Retirer",
    attach: "Joindre une photo ou un fichier",
    online: "en ligne",
    typing: "écrit…",
    seenNow: "vu à l’instant",
    seenMinutes: "vu il y a {n} min",
    seenToday: "vu aujourd’hui à {time}",
    seenYesterday: "vu hier à {time}",
    seenOn: "vu le {day} à {time}",
    photo: "Photo",
    file: "Fichier",
    uploading: "Envoi…",
    uploadFailed: "Impossible d’envoyer ce fichier (photos, PDF et texte, 12 Mo max).",
    removeFile: "Retirer ce fichier",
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
let previousMessage = null;
let auth = { passkeysAvailable: false, passkeysRegistered: false, lockSeconds: 0 };
let hiddenAt = null;

// Endpoints that answer 401 for a wrong password or fingerprint, not for a missing session.
const SIGN_IN_PATHS = ["/api/login", "/api/passkey/login", "/api/passkey/login/options"];

async function api(path, options = {}) {
  const res = await fetch(path, {
    credentials: "same-origin",
    ...options,
    headers: { ...(options.body ? { "Content-Type": "application/json" } : {}), ...(options.headers || {}) },
  });
  if (res.status === 401 && !SIGN_IN_PATHS.includes(path)) {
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

async function refreshAuth() {
  const { body } = await api("/api/me");
  auth = {
    passkeysAvailable: Boolean(body.passkeys?.available) && "PublicKeyCredential" in window && window.isSecureContext,
    passkeysRegistered: Boolean(body.passkeys?.registered),
    lockSeconds: body.lockSeconds || 0,
  };
  return body;
}

const canUsePasskey = () => auth.passkeysAvailable && auth.passkeysRegistered;

function showLogin() {
  const entering = $("#login").hidden; // false when already on this screen (several 401 at once)
  stopPolling();
  // Take the conversation off the screen, not just out of sight.
  resetMessages();
  $("#chat").hidden = true;
  $("#panel").hidden = true;
  $("#login").hidden = false;
  refreshAuth()
    .catch(() => {})
    .finally(() => {
      // With a working passkey the fingerprint is the only way shown; /#password brings the password back.
      const fingerprintOnly = canUsePasskey() && location.hash !== "#password";
      $("#passkey-login").hidden = !canUsePasskey();
      $("#password-fields").hidden = fingerprintOnly;
      if (canUsePasskey()) {
        if (entering && !document.hidden) unlockWithPasskey();
      } else {
        $("#login-password").focus();
      }
    });
}

let passkeyBusy = false;

async function unlockWithPasskey() {
  if (passkeyBusy) return;
  passkeyBusy = true;
  const error = $("#login-error");
  error.textContent = "";
  try {
    const opt = await api("/api/passkey/login/options", { method: "POST" });
    if (!opt.ok) {
      error.textContent = opt.status === 429 ? t("locked") : t("passkeyFailed");
      return;
    }
    const credential = await navigator.credentials.get({ publicKey: requestOptions(opt.body.options) });
    const res = await api("/api/passkey/login", { method: "POST", body: JSON.stringify({ credential: credentialJSON(credential) }) });
    if (res.ok) await showChat();
    else error.textContent = res.status === 429 ? t("locked") : t("passkeyFailed");
  } catch (err) {
    // Closing the fingerprint prompt is not an error worth showing.
    if (err?.name !== "NotAllowedError" && err?.name !== "AbortError") error.textContent = t("passkeyFailed");
  } finally {
    passkeyBusy = false;
  }
}

$("#passkey-login").addEventListener("click", () => unlockWithPasskey());

async function showChat() {
  $("#login").hidden = true;
  $("#chat").hidden = false;
  resetMessages();
  await loadMessages();
  startPolling();
  scrollToEnd();
}

$("#login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const error = $("#login-error");
  error.textContent = "";
  try {
    const res = await api("/api/login", { method: "POST", body: JSON.stringify({ password: $("#login-password").value }) });
    if (res.ok) {
      $("#login-password").value = "";
      await refreshAuth();
      await showChat();
    } else {
      error.textContent = res.status === 429 ? t("locked") : t("invalid");
    }
  } catch {
    error.textContent = t("network");
  }
});

// ---- chat ------------------------------------------------------------------

// Check marks of the user's messages, like a messaging app: sent, delivered (Pulse is online), read.
const TICKS = { sent: "✓", delivered: "✓✓", read: "✓✓" };
const ticksById = new Map();

function setTicks(el, status) {
  el.textContent = TICKS[status] || TICKS.sent;
  el.className = `ticks ${status}`;
  el.setAttribute("aria-label", t(`status_${status}`));
}

const dayKey = (date) => `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
const weekdayFormat = new Intl.DateTimeFormat(undefined, { weekday: "long" });
const longDateFormat = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "long" });
const longDateYearFormat = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "long", year: "numeric" });

function dayLabel(date) {
  const today = new Date();
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (dayKey(date) === dayKey(today)) return t("today");
  if (dayKey(date) === dayKey(yesterday)) return t("yesterday");
  const days = (new Date(today.getFullYear(), today.getMonth(), today.getDate()) - date) / 86_400_000;
  const label = days < 6 ? weekdayFormat.format(date) : date.getFullYear() === today.getFullYear() ? longDateFormat.format(date) : longDateYearFormat.format(date);
  return label.charAt(0).toUpperCase() + label.slice(1);
}

function appendMessage(m, previous) {
  const box = $("#messages");
  const date = new Date(m.createdAt);
  const newDay = !previous || dayKey(new Date(previous.createdAt)) !== dayKey(date);
  if (newDay) {
    const day = document.createElement("div");
    day.className = "day";
    day.textContent = dayLabel(date);
    box.append(day);
  }
  const el = document.createElement("div");
  el.className = `msg ${m.role}`;
  if (newDay || previous.role !== m.role) el.classList.add("first");
  for (const a of m.attachments || []) el.append(attachmentView(a));
  const text = document.createElement("span");
  text.textContent = m.text;
  if (!m.text) text.hidden = true;
  const meta = document.createElement("div");
  meta.className = "meta";
  const time = document.createElement("time");
  time.dateTime = m.createdAt;
  time.textContent = timeFormat.format(date);
  meta.append(time);
  if (m.role === "user") {
    const ticks = document.createElement("span");
    setTicks(ticks, m.status);
    ticksById.set(m.id, ticks);
    meta.append(ticks);
  }
  el.append(text, meta);
  box.append(el);
}

function attachmentView(a) {
  const link = document.createElement("a");
  link.href = `/api/attachments/${encodeURIComponent(a.id)}`;
  link.target = "_blank";
  link.rel = "noopener";
  if (a.kind === "image") {
    link.className = "attachment photo";
    const img = document.createElement("img");
    img.src = link.href;
    img.alt = a.name || t("photo");
    img.loading = "lazy";
    img.addEventListener("load", () => {
      const box = $("#messages");
      if (box.scrollHeight - box.scrollTop - box.clientHeight < img.height + 160) scrollToEnd();
    });
    link.append(img);
  } else {
    link.className = "attachment file";
    link.textContent = `📄 ${a.name || t("file")}${a.size ? ` · ${formatSize(a.size)}` : ""}`;
  }
  return link;
}

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

// ---- presence: "online", "typing…", "last seen 5 min ago" ----------------------

let presence = null;
const shortDateFormat = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" });

function presenceLabel(p) {
  if (!p) return "";
  if (p.typing) return t("typing");
  if (p.online) return t("online");
  if (!p.lastSeenAt) return "";
  const seen = new Date(p.lastSeenAt);
  const minutes = Math.floor((Date.now() - seen.getTime()) / 60_000);
  const time = timeFormat.format(seen);
  if (minutes < 1) return t("seenNow");
  if (minutes < 60) return t("seenMinutes").replace("{n}", String(minutes));
  const today = new Date();
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (dayKey(seen) === dayKey(today)) return t("seenToday").replace("{time}", time);
  if (dayKey(seen) === dayKey(yesterday)) return t("seenYesterday").replace("{time}", time);
  return t("seenOn").replace("{day}", shortDateFormat.format(seen)).replace("{time}", time);
}

function renderPresence() {
  const el = $("#presence");
  const label = presenceLabel(presence);
  if (el.textContent !== label) el.textContent = label;
  el.classList.toggle("live", Boolean(presence?.online || presence?.typing));
}

// One request at a time: overlapping loads (polling, push, coming back to the app, sending)
// used to append the same messages twice. A reset bumps the generation so a late answer is dropped.
let generation = 0;
let loading = null;
let loadAgain = false;

function resetMessages() {
  generation++;
  $("#messages").replaceChildren();
  ticksById.clear();
  pendingFiles = [];
  renderPendingFiles();
  presence = null;
  $("#presence").textContent = "";
  previousMessage = null;
  lastId = 0;
}

function loadMessages() {
  if (loading) {
    loadAgain = true;
    return loading;
  }
  loading = (async () => {
    do {
      loadAgain = false;
      await fetchMessages();
    } while (loadAgain);
  })().finally(() => {
    loading = null;
  });
  return loading;
}

async function fetchMessages() {
  const gen = generation;
  const res = await api(lastId ? `/api/messages?after=${lastId}` : "/api/messages");
  if (!res.ok || gen !== generation) return;
  const box = $("#messages");
  const nearEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  let added = false;
  for (const m of res.body.messages || []) {
    if (m.id <= lastId) continue;
    appendMessage(m, previousMessage);
    previousMessage = m;
    lastId = m.id;
    added = true;
  }
  for (const r of res.body.receipts || []) {
    const el = ticksById.get(r.id);
    if (el && !el.classList.contains(r.status)) setTicks(el, r.status);
  }
  if (res.body.presence) {
    presence = res.body.presence;
    renderPresence();
  }
  if (added && nearEnd) scrollToEnd();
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
  if (document.hidden) {
    hiddenAt = Date.now();
    return;
  }
  const away = hiddenAt === null ? 0 : Date.now() - hiddenAt;
  hiddenAt = null;
  if (!$("#chat").hidden) {
    // Lock at once instead of showing the conversation until the server says so.
    if (auth.lockSeconds > 0 && away > auth.lockSeconds * 1000) showLogin();
    else loadMessages().catch(() => {});
  } else if (!$("#login").hidden && canUsePasskey()) {
    unlockWithPasskey();
  }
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

// ---- files -----------------------------------------------------------------
// Photos are shrunk on the phone before leaving it: faster, lighter, and the canvas drops the
// EXIF data (GPS position included). PDF and plain text files are sent as they are.

const MAX_FILES = 4;
const MAX_SIDE = 1568; // larger images are downscaled by the model anyway
let pendingFiles = []; // {key, id|null, kind, name, thumb, failed}
let fileKey = 0;
let sendWhenReady = false; // "send" pressed while a photo was still uploading

$("#attach").addEventListener("click", () => $("#file-input").click());
$("#file-input").addEventListener("change", (event) => {
  const files = [...event.target.files].slice(0, MAX_FILES - pendingFiles.length);
  event.target.value = "";
  for (const file of files) addFile(file);
});

async function addFile(file) {
  const entry = { key: ++fileKey, id: null, kind: file.type.startsWith("image/") ? "image" : "file", name: file.name, thumb: null, failed: false };
  pendingFiles.push(entry);
  renderPendingFiles();
  try {
    let body = file;
    // Some phones give no type for .md or .csv files: they are plain text.
    let type = file.type || (/\.(txt|md|csv)$/i.test(file.name) ? "text/plain" : "application/octet-stream");
    if (entry.kind === "image" && file.type !== "image/gif") {
      const shrunk = await shrinkImage(file);
      body = shrunk.blob;
      type = "image/jpeg";
      entry.thumb = shrunk.thumb;
      renderPendingFiles();
    }
    const res = await fetch("/api/attachments", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": type, "X-File-Name": encodeURIComponent(file.name || "") },
      body,
    });
    if (res.status === 401) return showLogin();
    if (!res.ok) throw new Error(String(res.status));
    entry.id = (await res.json()).id;
  } catch {
    entry.failed = true;
  }
  renderPendingFiles();
  if (sendWhenReady && !pendingFiles.some((e) => e.id === null && !e.failed)) {
    sendWhenReady = false;
    $("#composer").requestSubmit();
  }
}

async function shrinkImage(file) {
  const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close?.();
  const blob = await new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("encode"))), "image/jpeg", 0.85),
  );
  const small = document.createElement("canvas");
  const s = 96 / Math.max(canvas.width, canvas.height);
  small.width = Math.max(1, Math.round(canvas.width * s));
  small.height = Math.max(1, Math.round(canvas.height * s));
  small.getContext("2d").drawImage(canvas, 0, 0, small.width, small.height);
  return { blob, thumb: small.toDataURL("image/jpeg", 0.7) };
}

function renderPendingFiles() {
  const box = $("#pending-files");
  box.replaceChildren();
  box.hidden = pendingFiles.length === 0;
  $("#attach").disabled = pendingFiles.length >= MAX_FILES;
  for (const entry of pendingFiles) {
    const chip = document.createElement("div");
    chip.className = `chip${entry.failed ? " failed" : ""}${entry.id === null && !entry.failed ? " busy" : ""}`;
    if (entry.thumb) {
      const img = document.createElement("img");
      img.src = entry.thumb;
      img.alt = "";
      chip.append(img);
    }
    const label = document.createElement("span");
    label.textContent = entry.failed ? t("uploadFailed") : entry.id === null ? t("uploading") : entry.kind === "image" ? t("photo") : entry.name || t("file");
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "✕";
    remove.setAttribute("aria-label", t("removeFile"));
    remove.addEventListener("click", () => {
      pendingFiles = pendingFiles.filter((e) => e !== entry);
      renderPendingFiles();
    });
    chip.append(label, remove);
    box.append(chip);
  }
}

$("#composer").addEventListener("submit", async (event) => {
  event.preventDefault();
  const text = input.value.trim();
  if (sending) return;
  if (pendingFiles.some((e) => e.id === null && !e.failed)) {
    sendWhenReady = true; // sent as soon as the upload ends
    return;
  }
  const ready = pendingFiles.filter((e) => e.id !== null);
  if (!text && ready.length === 0) return;
  sending = true;
  try {
    const res = await api("/api/messages", {
      method: "POST",
      body: JSON.stringify({ text, attachments: ready.map((e) => e.id) }),
    });
    if (res.ok) {
      input.value = "";
      input.style.height = "auto";
      pendingFiles = [];
      renderPendingFiles();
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

// ---- passkeys (WebAuthn) ---------------------------------------------------
// The server speaks the standard JSON form; recent browsers convert natively, older ones go through these helpers.

const toBuffer = (base64url) => urlBase64ToUint8Array(base64url).buffer;

function toBase64url(buffer) {
  let s = "";
  for (const b of new Uint8Array(buffer)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function creationOptions(o) {
  if (PublicKeyCredential.parseCreationOptionsFromJSON) return PublicKeyCredential.parseCreationOptionsFromJSON(o);
  return {
    ...o,
    challenge: toBuffer(o.challenge),
    user: { ...o.user, id: toBuffer(o.user.id) },
    excludeCredentials: (o.excludeCredentials || []).map((c) => ({ ...c, id: toBuffer(c.id) })),
  };
}

function requestOptions(o) {
  if (PublicKeyCredential.parseRequestOptionsFromJSON) return PublicKeyCredential.parseRequestOptionsFromJSON(o);
  return {
    ...o,
    challenge: toBuffer(o.challenge),
    allowCredentials: (o.allowCredentials || []).map((c) => ({ ...c, id: toBuffer(c.id) })),
  };
}

function credentialJSON(credential) {
  if (typeof credential.toJSON === "function") return credential.toJSON();
  const r = credential.response;
  const response = { clientDataJSON: toBase64url(r.clientDataJSON) };
  if (r.attestationObject) {
    response.attestationObject = toBase64url(r.attestationObject);
    response.transports = r.getTransports ? r.getTransports() : [];
  } else {
    response.authenticatorData = toBase64url(r.authenticatorData);
    response.signature = toBase64url(r.signature);
    if (r.userHandle) response.userHandle = toBase64url(r.userHandle);
  }
  return {
    id: credential.id,
    rawId: toBase64url(credential.rawId),
    type: credential.type,
    response,
    clientExtensionResults: credential.getClientExtensionResults ? credential.getClientExtensionResults() : {},
    authenticatorAttachment: credential.authenticatorAttachment || undefined,
  };
}

async function renderPasskeys(body) {
  const ul = section(body, t("fingerprint"));
  await refreshAuth();
  const info = document.createElement("li");
  info.className = "hint";
  ul.append(info);
  if (!auth.passkeysAvailable) {
    info.textContent = t("passkeyUnavailable");
    return;
  }
  const { body: data } = await api("/api/passkeys");
  const list = data.passkeys || [];
  info.textContent = list.length ? t("passkeyOn").replace("{n}", String(Math.round(auth.lockSeconds / 60) || 1)) : t("passkeyOff");
  list.forEach((p, i) => {
    row(ul, `${t("device")} ${i + 1}`, `${t("added")} ${dayFormat.format(new Date(p.createdAt))}`, () =>
      api(`/api/passkeys/${p.id}`, { method: "DELETE" }), t("remove"));
  });
  const li = document.createElement("li");
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = t("enablePasskey");
  button.addEventListener("click", async () => {
    button.disabled = true;
    try {
      const opt = await api("/api/passkey/register/options", { method: "POST" });
      if (!opt.ok) throw new Error("options");
      const credential = await navigator.credentials.create({ publicKey: creationOptions(opt.body.options) });
      const res = await api("/api/passkey/register", { method: "POST", body: JSON.stringify({ credential: credentialJSON(credential) }) });
      if (!res.ok) throw new Error("register");
      openTab("settings");
    } catch (err) {
      button.disabled = false;
      if (err?.name === "InvalidStateError") info.textContent = t("passkeyExists");
      else if (err?.name !== "NotAllowedError" && err?.name !== "AbortError") info.textContent = t("passkeyError");
    }
  });
  li.append(button);
  ul.append(li);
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

  await renderPasskeys(body);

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
    const body = await refreshAuth();
    if (body.authenticated) await showChat();
    else showLogin();
  } catch {
    showLogin();
  }
})();
