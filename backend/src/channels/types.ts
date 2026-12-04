/**
 * A delivery channel only tells the user that something is waiting.
 * The notification content is deliberately neutral: the message itself is read in the app.
 */
export interface Channel {
  readonly name: string;
  notify(): Promise<void>;
}
