// A synthetic visitor who really speaks: used by the voice and acceptance tests.
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { synthesize } from '../src/voice.ts';

const VISITOR_VOICE = 'EXAVITQu4vr4xnSDxMaL';
const CHUNK = 3200; // 100 ms of 16 kHz PCM16
export const pick = (words: string) => { const list = words.split(' '); return list[Math.floor(Math.random() * list.length)]; };

/** Behaves like public/client.js: sends mic audio non-stop and "plays" replies in real time. */
export class Visitor {
  events: { at: number; type: string; [key: string]: any }[] = [];
  private queue: Buffer[] = [];
  private timer: NodeJS.Timeout;
  private playUntil = 0;
  lastSpokenAt = 0;
  startedSpeakingAt = 0;

  constructor(private socket: WebSocket) {
    socket.on('message', (data: Buffer, isBinary) => {
      const at = Date.now();
      if (isBinary) {
        if (data[0] !== 1) return void this.events.push({ at, type: 'picture' });
        this.playUntil = Math.max(this.playUntil, at) + (data.length - 1) / 48;
        return void this.events.push({ at, type: 'audio' });
      }
      const message = JSON.parse(data.toString());
      this.events.push({ at, ...message });
      if (process.env.VERBOSE && !['partial', 'state'].includes(message.type)) console.log(JSON.stringify(message).slice(0, 300));
      if (message.type === 'stop_audio') this.playUntil = 0;
      if (message.type === 'speech_end') {
        const until = this.playUntil;
        setTimeout(() => { if (this.playUntil >= until) socket.send(JSON.stringify({ type: 'played', id: message.id })); }, until - at);
      }
    });
    this.timer = setInterval(() => {
      if (socket.readyState !== WebSocket.OPEN) return;
      const chunk = this.queue.shift();
      if (chunk) this.lastSpokenAt = Date.now();
      socket.send(chunk ?? Buffer.alloc(CHUNK));
    }, 100);
  }

  async waitFor(what: string, test: () => unknown, ms = 20_000) {
    const deadline = Date.now() + ms;
    while (!test()) {
      assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  async startSpeaking(text: string) {
    const parts: Buffer[] = [];
    for await (const part of synthesize(text, undefined, 'pcm_16000', VISITOR_VOICE)) parts.push(part);
    let pcm = Buffer.concat(parts);
    // Drop trailing silence, so the measurement starts at the last real sound.
    let end = pcm.length - (pcm.length % 2);
    while (end > 2 && Math.abs(pcm.readInt16LE(end - 2)) < 300) end -= 2;
    pcm = pcm.subarray(0, end);
    for (let i = 0; i < pcm.length; i += CHUNK) this.queue.push(Buffer.concat([pcm.subarray(i, i + CHUNK), Buffer.alloc(Math.max(0, i + CHUNK - pcm.length))]));
    this.startedSpeakingAt = Date.now();
  }

  /** Waits until the agent has said everything: nothing is planned, being sent or playing for 0.7 s. */
  quiet = () => {
    let since = 0;
    return this.waitFor('the reply to finish', () => {
      const state = this.events.findLast((e) => e.type === 'state')?.state;
      const done = (state === undefined || state === 'listening') && Date.now() > this.playUntil && this.events.some((e) => e.type === 'audio');
      if (!done) since = 0;
      else since ||= Date.now();
      return done && Date.now() - since > 700;
    }, 40_000);
  };

  /** Says something, waits for the whole reply, returns what the agent said. */
  async say(text: string) {
    const from = this.events.length;
    await this.startSpeaking(text);
    await this.waitFor('the end of my sentence', () => !this.queue.length);
    const spokenAt = this.lastSpokenAt;
    // The reply is the first audio after the agent's first line that follows ours.
    await this.waitFor('a reply', () => {
      const said = this.events.slice(from);
      const mine = said.findIndex((e) => e.type === 'line' && e.who === 'you');
      const theirs = said.findIndex((e, i) => i > mine && e.type === 'line' && e.who === 'agent');
      return mine >= 0 && theirs >= 0 && said.slice(theirs).some((e) => e.type === 'audio');
    });
    const heard = this.events.slice(from).filter((e) => e.type === 'line' && e.who === 'you');
    const reply = this.events.slice(this.events.indexOf(heard[0]));
    const line = reply.find((e) => e.type === 'line' && e.who === 'agent')!;
    const first = reply.slice(reply.indexOf(line)).find((e) => e.type === 'audio')!;
    console.log(`TURN total=${first.at - spokenAt} endpoint=${heard[0].at - spokenAt} model=${line.at - heard[0].at} tts=${first.at - line.at} heard="${heard.map((h) => h.text).join(' | ')}"`);
    await this.quiet();
    return this.events.slice(from).filter((e) => e.type === 'line' && e.who === 'agent').map((e) => e.text).join(' ');
  }

  close() { clearInterval(this.timer); this.socket.close(); }
}
