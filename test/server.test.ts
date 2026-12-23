// Who may start a session, and what is written to disk. No CRM or voice calls are made.
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import WebSocket from 'ws';
import { Budget } from '../src/budget.ts';
import { toLogLine } from '../src/journal.ts';
import { startServer } from '../src/server.ts';

const CODE = 'test-code-0123456789';
const folder = () => mkdtempSync(join(tmpdir(), 'server-'));
const firstMessage = (url: string) => new Promise<any>((resolve, reject) => {
  const socket = new WebSocket(url);
  socket.on('message', (data) => { resolve(JSON.parse(data.toString())); socket.close(); });
  socket.on('error', reject);
});

it('needs the access code and stops at the daily limit', async () => {
  const dataDir = folder();
  writeFileSync(join(dataDir, 'spending.json'), JSON.stringify({ day: new Date().toISOString().slice(0, 10), spent: 5.01 }));
  const server = await startServer({ port: 0, dataDir, accessCode: CODE, dailyBudget: 5 });
  const url = `ws://localhost:${server.port}/session`;
  try {
    assert.match((await firstMessage(url)).text, /full link/);
    assert.match((await firstMessage(`${url}?k=wrong`)).text, /full link/);
    assert.match((await firstMessage(`${url}?k=${CODE}`)).text, /limit for today/);
  } finally {
    await server.close();
  }
});

it('adds up spending, survives a restart and starts again the next day', () => {
  const file = join(folder(), 'spending.json');
  const budget = new Budget(file, 0.1);
  budget.addListening(300);
  assert.equal(budget.exhausted, false);
  budget.addSpeech(2500);
  assert.equal(budget.exhausted, true);
  budget.save();
  assert.equal(new Budget(file, 0.1).exhausted, true);
  writeFileSync(file, JSON.stringify({ day: '2020-01-01', spent: 99 }));
  assert.equal(new Budget(file, 0.1).exhausted, false);
});

it('keeps emails and phone numbers out of the log', () => {
  const line = toLogLine({ type: 'say', at: 1766480000000, text: 'Email peter@example.com, phone +1 202 555 0143, name Peter.' });
  assert.equal(line, '{"type":"say","at":1766480000000,"text":"Email <email>, phone <phone>, name Peter."}');
});
