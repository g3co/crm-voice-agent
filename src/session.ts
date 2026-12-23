// One visitor: a private browser context, one conversation, one web socket.

import type Anthropic from '@anthropic-ai/sdk';
import type { Browser, BrowserContext, Page } from 'playwright';
import type { WebSocket } from 'ws';
import { Agent, DEFAULT_MODEL } from './agent.ts';
import type { Budget } from './budget.ts';
import { Crm } from './crm.ts';
import { Journal, type JournalEvent } from './journal.ts';
import { Listener, Speaker } from './voice.ts';

const VIEWPORT = { width: 1280, height: 800 };
// How long after the last sound of speech to wait for words before going on.
const NO_WORDS_MS = 2500;
const GREETING = "Hi! I'm your guide to this CRM. Ask me to walk you through creating a contact, or just tell me who to add.";

// First byte of a binary message to the page.
const AUDIO = 1;
const PICTURE = 2;

const plain = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

export class Session {
  private journal: Journal;
  private listener: Listener;
  private speaker: Speaker;
  private context!: BrowserContext;
  private agent!: Agent;
  private turn: { stop: AbortController; finished: Promise<void> } | null = null;
  private missed: string[] = [];
  private cutOff = false; // interrupted, and nothing has replaced the lost reply yet
  private noWords: NodeJS.Timeout | undefined;
  private lastHeard = { text: '', at: 0 };
  lastActivity = Date.now();

  constructor(private socket: WebSocket, private options: { browser: Browser; client: Anthropic; budget: Budget; crmUrls: string[]; model?: string; onEvent?: (event: JournalEvent) => void }) {
    this.journal = new Journal((event) => {
      options.onEvent?.(event);
      if (event.type === 'model') options.budget.addModel(options.model ?? DEFAULT_MODEL, event.inputTokens, event.outputTokens);
      if (event.type === 'tool') this.send({ type: 'state', state: 'acting' });
      if (event.type === 'result') this.send({ type: 'state', state: 'thinking' });
      if (event.type === 'user' || event.type === 'say') this.send({ type: 'line', who: event.type === 'user' ? 'you' : 'agent', text: event.text });
    });
    this.speaker = new Speaker({
      onStart: (id) => this.send({ type: 'speech_start', id }),
      onAudio: (pcm) => this.sendBinary(AUDIO, pcm),
      onFirstAudio: (firstAudioMs) => this.journal.add({ type: 'voice', firstAudioMs }),
      onEnd: (id) => this.send({ type: 'speech_end', id }),
      onError: (message) => this.fail(message, 'Voice output failed. You can read the replies instead.'),
    });
    this.listener = new Listener({
      onPartial: (text) => {
        // The recogniser sometimes repeats a phrase it has just finished.
        if (Date.now() - this.lastHeard.at < 1500 && plain(this.lastHeard.text).startsWith(plain(text))) return;
        this.interrupt();
        this.send({ type: 'partial', text });
        // An "uh" may never become a phrase. Without this, the agent would stay silent.
        clearTimeout(this.noWords);
        this.noWords = setTimeout(() => { if (this.cutOff) void this.answer(null); }, NO_WORDS_MS);
      },
      onUtterance: (text) => void this.hear(text),
      onError: (message) => this.fail(message, 'Speech recognition had a problem. You can type instead.'),
    });
  }

  async start(): Promise<void> {
    const { browser, client, crmUrls, model } = this.options;
    this.context = await browser.newContext({ viewport: VIEWPORT });
    if (this.socket.readyState !== this.socket.OPEN) return void (await this.context.close()); // left already
    const crm = new Crm(this.context, crmUrls);
    crm.onPage = (page) => this.streamPicture(page);
    this.agent = new Agent({ client, crm, journal: this.journal, model, onSay: (text) => this.speak(text) });
    this.socket.on('message', (data, isBinary) => this.receive(data as Buffer, isBinary));
    await crm.start();
    this.send({ type: 'ready' });
    this.journal.add({ type: 'say', text: GREETING });
    this.speak(GREETING);
  }

  private speak(text: string): void {
    this.options.budget.addSpeech(text.length);
    this.speaker.say(text);
  }

  async close(): Promise<void> {
    clearTimeout(this.noWords);
    this.cutOff = false;
    this.turn?.stop.abort();
    this.speaker.stop();
    this.listener.close();
    await this.context?.close().catch(() => {});
  }

  private receive(data: Buffer, isBinary: boolean): void {
    if (isBinary) {
      this.options.budget.addListening(data.length / 32000); // 16 kHz, 2 bytes per sample
      return this.listener.push(data);
    }
    let message: any;
    try { message = JSON.parse(data.toString()); } catch { return; }
    if (message.type === 'played') this.speaker.played(Number(message.id));
    if (message.type === 'text' && typeof message.text === 'string' && message.text.trim()) void this.hear(message.text.trim().slice(0, 500));
  }

  /** The user started talking: be quiet and stop planning. */
  private interrupt(): void {
    this.lastActivity = Date.now();
    if (!this.turn && !this.speaker.speaking) return;
    this.cutOff = true;
    this.turn?.stop.abort();
    this.missed.push(...this.speaker.stop());
    this.send({ type: 'stop_audio' });
  }

  private async hear(text: string): Promise<void> {
    this.lastHeard = { text, at: Date.now() };
    this.interrupt();
    await this.answer(text);
  }

  /** Runs one turn: an answer to the user, or with null, the reply that was cut off by a sound. */
  private async answer(text: string | null): Promise<void> {
    clearTimeout(this.noWords);
    this.cutOff = false;
    this.send({ type: 'state', state: 'thinking' });
    const previous = this.turn?.finished;
    const stop = new AbortController();
    const finished = (async () => {
      await previous; // a browser action already under way is allowed to finish
      const missed = this.missed.length ? `The user did not hear all of this: ${this.missed.join(' ')}` : '';
      this.missed = [];
      if (text === null) await this.agent.resume(stop.signal, missed);
      else await this.agent.handle(text, stop.signal, missed && `The user interrupted you. ${missed}`);
    })();
    const turn = { stop, finished };
    this.turn = turn;
    await finished;
    if (this.turn !== turn) return;
    this.turn = null;
    this.send({ type: 'state', state: 'listening' });
  }

  private async streamPicture(page: Page): Promise<void> {
    const cdp = await this.context.newCDPSession(page);
    cdp.on('Page.screencastFrame', ({ data, sessionId }) => {
      // Skip frames for a slow connection, so the picture stays current.
      if (this.socket.bufferedAmount < 500_000) this.sendBinary(PICTURE, Buffer.from(data, 'base64'));
      cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
    });
    await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 70, maxWidth: VIEWPORT.width, maxHeight: VIEWPORT.height });
  }

  private fail(detail: string, forUser: string): void {
    this.journal.add({ type: 'error', message: detail });
    console.error('session error:', detail);
    this.send({ type: 'notice', text: forUser });
  }

  private send(message: object): void {
    if (this.socket.readyState === this.socket.OPEN) this.socket.send(JSON.stringify(message));
  }

  private sendBinary(kind: number, data: Buffer): void {
    if (this.socket.readyState === this.socket.OPEN) this.socket.send(Buffer.concat([Buffer.from([kind]), data]));
  }
}
