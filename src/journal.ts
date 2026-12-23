// One ordered record of a session: what was heard, decided, done and said.
// It answers "what did you do?" and shows which layer failed: hearing (user),
// deciding (tool) or reading the screen (result).

export type JournalEvent =
  | { type: 'user'; text: string }
  | { type: 'tool'; name: string; input: unknown }
  | { type: 'result'; name: string; ms: number; result: unknown }
  | { type: 'say'; text: string }
  | { type: 'blocked'; text: string }
  | { type: 'interrupted' }
  | { type: 'model'; ms: number; firstSpeechMs: number | null; inputTokens: number; outputTokens: number }
  | { type: 'voice'; firstAudioMs: number }
  | { type: 'error'; message: string };

/** One JSON line for the log file, without email addresses and phone numbers. */
export function toLogLine(event: object): string {
  return JSON.stringify(event, (name, value) =>
    typeof value !== 'string' || name === 'id' ? value : value.replace(/[^\s@",;]+@[^\s@",;]+/g, '<email>').replace(/\+?\d[\d\s().-]{5,}\d/g, '<phone>'),
  );
}

export class Journal {
  readonly events: (JournalEvent & { at: number })[] = [];

  constructor(private onEvent: (event: JournalEvent & { at: number }) => void = () => {}) {}

  add(event: JournalEvent): void {
    const stamped = { at: Date.now(), ...event };
    this.events.push(stamped);
    this.onEvent(stamped);
  }

  /** Completed browser actions with their verified outcome, oldest first. */
  actions(): { action: string; result: unknown }[] {
    return this.events.flatMap((e) => (e.type === 'result' && e.name !== 'get_action_log' ? [{ action: e.name, result: e.result }] : []));
  }
}
