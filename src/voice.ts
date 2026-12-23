// Ears and mouth: ElevenLabs realtime speech-to-text and streaming text-to-speech.

import { Agent as HttpAgent, fetch } from 'undici';
import WebSocket from 'ws';

const API = 'api.elevenlabs.io';
const VOICE = process.env.TTS_VOICE ?? 'JBFqnCBsd6RMkjVDRZzb';
const TTS_MODEL = process.env.TTS_MODEL ?? 'eleven_flash_v2_5';
// Reusing an open connection halves the time to the first sound (0.5 s to 0.25 s).
const connection = new HttpAgent({ keepAliveTimeout: 120_000 });
const key = () => process.env.ELEVENLABS_API_KEY ?? '';

export type ListenerEvents = {
  onPartial: (text: string) => void; // words so far, used to detect an interruption
  onUtterance: (text: string) => void; // the user finished a turn
  onError: (message: string) => void;
};

/** Streams 16 kHz mono PCM in and reports what the user says. */
export class Listener {
  private socket: WebSocket | null = null;
  private waiting: Buffer[] = [];

  constructor(private events: ListenerEvents) {}

  push(pcm: Buffer): void {
    if (!this.socket) this.connect();
    if (this.socket!.readyState === WebSocket.OPEN) this.send(pcm);
    else if (this.waiting.length < 50) this.waiting.push(pcm);
  }

  close(): void {
    this.socket?.close();
    this.socket = null;
  }

  private connect(): void {
    const query = new URLSearchParams({
      model_id: 'scribe_v3_live',
      audio_format: 'pcm_16000',
      language_code: 'en',
      // Ends a turn by meaning, not only by a pause. The defaults took about 1.75 s
      // to end a turn; these values take 0.45 to 0.86 s on the same recordings.
      commit_strategy: 'turn_prediction',
      end_of_turn_threshold: '0.7',
      end_of_turn_silence_ms: '500',
    });
    const socket = new WebSocket(`wss://${API}/v1/speech-to-text/realtime?${query}`, { headers: { 'xi-api-key': key() } });
    this.socket = socket;
    socket.on('open', () => {
      this.waiting.forEach((pcm) => this.send(pcm));
      this.waiting = [];
    });
    socket.on('message', (raw) => {
      const message = JSON.parse(raw.toString());
      const text = (message.text ?? '').trim();
      if (message.message_type === 'partial_transcript') { if (/\w/.test(text)) this.events.onPartial(text); }
      else if (message.message_type === 'committed_transcript') { if (/\w/.test(text)) this.events.onUtterance(text); }
      else if (message.error) this.events.onError(`${message.message_type}: ${message.error}`);
    });
    socket.on('error', (error) => this.events.onError(error.message));
    // Forget a closed socket; the next audio chunk opens a new one.
    socket.on('close', () => { if (this.socket === socket) this.socket = null; });
  }

  private send(pcm: Buffer): void {
    this.socket!.send(JSON.stringify({ message_type: 'input_audio_chunk', audio_base_64: pcm.toString('base64'), commit: false, sample_rate: 16000 }));
  }
}

/** Requests speech and yields raw PCM chunks as they arrive. */
export async function* synthesize(text: string, signal?: AbortSignal, format = 'pcm_24000', voice = VOICE): AsyncGenerator<Buffer> {
  const response = await fetch(`https://${API}/v1/text-to-speech/${voice}/stream?output_format=${format}`, {
    method: 'POST',
    signal,
    dispatcher: connection,
    headers: { 'xi-api-key': key(), 'content-type': 'application/json' },
    body: JSON.stringify({ text, model_id: TTS_MODEL }),
  });
  if (!response.ok || !response.body) throw new Error(`Speech synthesis failed with HTTP ${response.status}`);
  for await (const chunk of response.body) yield Buffer.from(chunk);
}

export type SpeakerEvents = {
  onStart: (id: number, text: string) => void;
  onAudio: (pcm: Buffer) => void;
  onFirstAudio: (ms: number) => void; // how long synthesis took to start
  onEnd: (id: number) => void;
  onError: (message: string) => void;
};

/**
 * Speaks sentences in order. The next sentence is requested while the current
 * one is still arriving, so there is no gap between them.
 */
export class Speaker {
  private nextId = 1;
  private stopper = new AbortController();
  private lastSent: Promise<void> = Promise.resolve();
  private unheard = new Map<number, string>();

  constructor(private events: SpeakerEvents) {}

  say(text: string): void {
    const id = this.nextId++;
    const { signal } = this.stopper;
    this.unheard.set(id, text);

    const chunks: Buffer[] = [];
    let wake = () => {};
    let done = false;
    let started = false;
    let failed = '';
    const requested = Date.now();
    void (async () => {
      try {
        for await (const chunk of synthesize(text, signal)) {
          if (!chunks.length && !started) { started = true; this.events.onFirstAudio(Date.now() - requested); }
          chunks.push(chunk);
          wake();
        }
      } catch (error) {
        failed = String(error);
      }
      done = true;
      wake();
    })();

    this.lastSent = this.lastSent.then(async () => {
      if (signal.aborted) return;
      this.events.onStart(id, text);
      while (!signal.aborted) {
        const chunk = chunks.shift();
        if (chunk) this.events.onAudio(chunk);
        else if (done) break;
        else await new Promise<void>((resolve) => { wake = resolve; if (chunks.length || done) resolve(); });
      }
      if (signal.aborted) return;
      if (failed) this.events.onError(failed);
      this.events.onEnd(id);
    });
  }

  /** The client reports a sentence as fully played. */
  played(id: number): void {
    this.unheard.delete(id);
  }

  get speaking(): boolean {
    return this.unheard.size > 0;
  }

  /** Stops at once and returns the sentences the user did not hear in full. */
  stop(): string[] {
    this.stopper.abort();
    this.stopper = new AbortController();
    const missed = [...this.unheard.values()];
    this.unheard.clear();
    return missed;
  }
}
