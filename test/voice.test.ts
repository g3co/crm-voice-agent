// Full loop with real speech: a synthetic visitor talks to the running server
// in real time, and we measure from the last spoken sample to the first audio back.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import WebSocket from 'ws';
import type { JournalEvent } from '../src/journal.ts';
import { claimsSuccess } from '../src/agent.ts';
import { startServer } from '../src/server.ts';
import { pick, Visitor } from './visitor.ts';

// DEMO_URL=wss://host/session?k=... runs the same scenario against a deployed demo.
const REMOTE = process.env.DEMO_URL;

describe('Voice', { concurrency: 3, timeout: 110_000 }, () => {
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  const visitors: Visitor[] = [];
  const journal: JournalEvent[] = [];
  before(async () => { if (!REMOTE) server = await startServer({ port: 0, dataDir: mkdtempSync(join(tmpdir(), 'voice-')), onEvent: (event) => journal.push(event) }); });
  after(async () => { visitors.forEach((v) => v.close()); await server?.close(); });

  const visit = async () => {
    const visitor = new Visitor(new WebSocket(REMOTE ?? `ws://localhost:${server!.port}/session`));
    visitors.push(visitor);
    await visitor.waitFor('the CRM', () => visitor.events.some((e) => e.type === 'ready'), 40_000);
    await visitor.quiet();
    return visitor;
  };

  it('creates a contact by voice', async () => {
    const visitor = await visit();
    const first = pick('Peter Anna Martin Laura Simon Julia Victor Emma Oscar Helen');
    const last = pick('Baker Fisher Cooper Mason Walker Turner Parker Carter Hunter Miller Porter Taylor');
    const mailbox = pick('maple river stone garden window silver orange planet button candle');
    await visitor.say('Walk me through creating a contact.');
    await visitor.say(`The first name is ${first} and the last name is ${last}.`);
    await visitor.say(`The email is ${mailbox} at example dot com.`);
    const readBack = await visitor.say("That's all. No other details.");
    assert.ok(readBack.includes(last), `the values are read back before saving: ${readBack}`);
    assert.ok(readBack.includes(mailbox), `the email is read back before saving: ${readBack}`);
    const saved = () => journal.some((e) => e.type === 'result' && e.name === 'save_contact' && (e.result as any).ok);
    assert.equal(saved(), false, 'nothing is saved before the user agrees');
    const outcome = await visitor.say('Yes, please save it.');
    if (!REMOTE) assert.ok(saved(), 'the record was saved and verified');
    assert.ok(outcome.split(/(?<=[.!?]) /).some(claimsSuccess), `the agent confirms the save: ${outcome}`);
    assert.ok(visitor.events.filter((e) => e.type === 'picture').length > 5, 'the CRM picture is streamed');
    visitor.close();
  });

  it('goes quiet quickly when interrupted', async () => {
    const visitor = await visit();
    const from = visitor.events.length;
    await visitor.startSpeaking('Please explain what a CRM is and what every field on the contact form means.');
    await visitor.waitFor('the agent to talk', () => visitor.events.slice(from).filter((e) => e.type === 'audio').length > 5);
    await new Promise((r) => setTimeout(r, 1200));
    const mark = visitor.events.length;
    await visitor.startSpeaking('Wait, stop. Just open the form please.');
    await visitor.waitFor('silence', () => visitor.events.slice(mark).some((e) => e.type === 'stop_audio'), 5000);
    const stopped = visitor.events.slice(mark).find((e) => e.type === 'stop_audio')!;
    console.log(`BARGE_IN ${stopped.at - visitor.startedSpeakingAt}`);
    await visitor.waitFor('the new request to be heard', () => visitor.events.slice(mark).some((e) => e.type === 'line' && e.who === 'you'));
    await visitor.quiet();
    visitor.close();
  });

  it('goes on by itself when a sound without words cuts it off', async () => {
    const visitor = await visit();
    const from = visitor.events.length;
    await visitor.startSpeaking('Please explain what a CRM is and what every field on the contact form means.');
    await visitor.waitFor('the agent to talk', () => visitor.events.slice(from).filter((e) => e.type === 'audio').length > 5);
    await new Promise((r) => setTimeout(r, 1200));
    const mark = visitor.events.length;
    await visitor.startSpeaking('Uh.');
    await visitor.waitFor('silence', () => visitor.events.slice(mark).some((e) => e.type === 'stop_audio'), 5000);
    const stopped = visitor.events.findIndex((e, i) => i >= mark && e.type === 'stop_audio');
    await visitor.waitFor('the agent to go on', () => visitor.events.slice(stopped + 1).some((e) => e.type === 'audio'), 12_000);
    console.log(`RESUMED ${visitor.events.slice(stopped + 1).find((e) => e.type === 'audio')!.at - visitor.events[stopped].at}`);
    visitor.close();
  });
});
