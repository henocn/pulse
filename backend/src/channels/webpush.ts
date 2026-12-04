import { sendNotification, setVapidDetails, type PushSubscription } from "web-push";
import type { Config } from "../config.ts";
import type { Store } from "../db/store.ts";
import type { Channel } from "./types.ts";

const PREVIEW_CHARS = 120;

/** Shortens on a word boundary, with an ellipsis. */
export function previewOf(text: string, max: number = PREVIEW_CHARS): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max);
  const space = cut.lastIndexOf(" ");
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/**
 * Web Push (VAPID). Requires HTTPS in production. The payload is encrypted end to end for the
 * device (RFC 8291): the push service cannot read it. It holds message text only with PULSE_NOTIFY_PREVIEW.
 */
export class WebPushChannel implements Channel {
  readonly name = "webpush";
  readonly #cfg: Config;
  readonly #store: Store;

  constructor(cfg: Config, store: Store) {
    this.#cfg = cfg;
    this.#store = store;
    if (this.enabled) {
      setVapidDetails(cfg.secrets.vapidSubject, cfg.secrets.vapidPublic, cfg.secrets.vapidPrivate);
    }
  }

  get enabled(): boolean {
    return Boolean(this.#cfg.secrets.vapidPublic && this.#cfg.secrets.vapidPrivate);
  }

  async notify(preview?: string): Promise<void> {
    if (!this.enabled) return;
    const { title, body, preview: showPreview } = this.#cfg.notify;
    const text = showPreview && preview ? previewOf(preview) : "";
    const payload = JSON.stringify({ title, body: text || body });
    for (const sub of this.#store.listPushSubscriptions()) {
      try {
        await sendNotification(sub as PushSubscription, payload, { TTL: 3600, urgency: "normal" });
      } catch (err) {
        const status = (err as { statusCode?: number }).statusCode;
        if (status === 404 || status === 410) this.#store.removePushSubscription(sub.endpoint);
        else console.error(`[webpush] delivery failed (${status ?? "network"})`);
      }
    }
  }
}
