/**
 * A delivery channel tells the user that something is waiting.
 * By default the notification is neutral; `preview` (the start of the message) is shown only when
 * the user opted in with PULSE_NOTIFY_PREVIEW.
 */
export interface Channel {
  readonly name: string;
  notify(preview?: string): Promise<void>;
}
