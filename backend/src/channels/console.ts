import type { Channel } from "./types.ts";

/** Development channel: only logs that a notification would have been sent. */
export class ConsoleChannel implements Channel {
  readonly name = "console";
  notifications = 0;

  async notify(_preview?: string): Promise<void> {
    this.notifications++;
    console.log("[channel:console] notification");
  }
}
