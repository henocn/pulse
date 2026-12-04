import { sendNotification, setVapidDetails, type PushSubscription } from "web-push";
import type { Config } from "../config.ts";
import type { Store } from "../db/store.ts";
import type { Channel } from "./types.ts";

/** Web Push (VAPID). Requires HTTPS in production. The payload never contains message text. */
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

  async notify(): Promise<void> {
    if (!this.enabled) return;
    const payload = JSON.stringify({ title: this.#cfg.notify.title, body: this.#cfg.notify.body });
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
