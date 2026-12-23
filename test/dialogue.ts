// A text conversation with the real agent in the real CRM, without speech.
import assert from 'node:assert/strict';
import Anthropic from '@anthropic-ai/sdk';
import type { Browser } from 'playwright';
import { Agent } from '../src/agent.ts';
import { Crm } from '../src/crm.ts';
import { Journal } from '../src/journal.ts';

const URLS = process.env.CRM_URL?.split(',') ?? ['https://demo.us.espocrm.com/', 'https://demo.eu.espocrm.com/'];
export const uniqueName = () => 'Test' + [...String(Date.now() * 100 + Math.floor(Math.random() * 100))].map((d) => 'abcdefghij'[+d]).join('');

export const beginDialogue = async (browser: Browser, label: string) => {
  const crm = new Crm(await browser.newContext({ viewport: { width: 1280, height: 800 } }), URLS);
  await crm.start();
  const journal = new Journal((e) => {
    if (process.env.VERBOSE) console.log(`[${label}] ${JSON.stringify({ ...e, at: undefined }).slice(0, 400)}`);
  });
  const agent = new Agent({ client: new Anthropic(), crm, journal, onSay: () => {}, model: process.env.AGENT_MODEL });
  const results = (name: string) => journal.events.flatMap((e) => (e.type === 'result' && e.name === name ? [e.result as any] : []));
  /** Sends an utterance and returns everything said in reply. */
  const tell = async (text: string, signal?: AbortSignal) => {
    const from = journal.events.length;
    await agent.handle(text, signal);
    const events = journal.events.slice(from);
    assert.deepEqual(events.filter((e) => e.type === 'error' && !/closed/.test(e.message)), []);
    const said = events.flatMap((e) => (e.type === 'say' ? [e] : []));
    if (said[0]) console.log(`LATENCY ${said[0].at - events[0].at}`);
    return said.map((e) => e.text).join(' ');
  };
  return { crm, journal, tell, results };
};
