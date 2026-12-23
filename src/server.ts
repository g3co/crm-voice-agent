import Anthropic from '@anthropic-ai/sdk';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { createWriteStream, mkdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { WebSocketServer } from 'ws';
import { warmUp } from './agent.ts';
import { Budget } from './budget.ts';
import { toLogLine, type JournalEvent } from './journal.ts';
import { Session } from './session.ts';

const MAX_SESSIONS = Number(process.env.MAX_SESSIONS ?? 3);
const IDLE_MS = Number(process.env.IDLE_MINUTES ?? 10) * 60_000;
const MAX_MS = Number(process.env.MAX_SESSION_MINUTES ?? 15) * 60_000;
const CRM_URLS = process.env.CRM_URL?.split(',') ?? ['https://demo.us.espocrm.com/', 'https://demo.eu.espocrm.com/'];
const FILES: Record<string, [file: string, type: string]> = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/client.js': ['client.js', 'text/javascript; charset=utf-8'],
  '/mic.js': ['mic.js', 'text/javascript; charset=utf-8'],
};

export type ServerOptions = {
  port: number;
  dataDir: string; // session logs and today's spending
  accessCode?: string; // visitors need /?k=<code>; without one the server is local only
  dailyBudget?: number; // US dollars
  onEvent?: (event: JournalEvent) => void;
};

export async function startServer(options: ServerOptions): Promise<{ port: number; close: () => Promise<void> }> {
  const { accessCode, dataDir, dailyBudget = 5 } = options;
  for (const name of ['ANTHROPIC_API_KEY', 'ELEVENLABS_API_KEY']) {
    if (!process.env[name]) throw new Error(`${name} is not set. See .env.example.`);
  }
  if (!(dailyBudget > 0)) throw new Error('DAILY_BUDGET_USD must be a positive number.');
  const model = process.env.AGENT_MODEL || undefined;
  const client = new Anthropic();
  const budget = new Budget(join(dataDir, 'spending.json'), dailyBudget);
  mkdirSync(join(dataDir, 'sessions'), { recursive: true });
  const [browser] = await Promise.all([chromium.launch(), warmUp(client, model)]);

  const http = createServer(async (request, response) => {
    const file = FILES[(request.url ?? '/').split('?')[0]];
    if (!file) return void response.writeHead(404).end('Not found');
    response.writeHead(200, { 'content-type': file[1], 'cache-control': 'no-cache' });
    response.end(await readFile(new URL(`../public/${file[0]}`, import.meta.url)));
  });

  let active = 0;
  const sockets = new WebSocketServer({ server: http, path: '/session', maxPayload: 64 * 1024 });
  sockets.on('connection', async (socket, request) => {
    const end = (text: string) => {
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify({ type: 'ended', text }));
      socket.close();
    };
    const code = new URL(request.url ?? '/', 'http://localhost').searchParams.get('k') ?? '';
    if (accessCode && !sameText(code, accessCode)) return end('This demo opens only with its full link. Please check that you copied all of it.');
    if (budget.exhausted) return end('The demo has reached its limit for today. Please come back tomorrow.');
    if (active >= MAX_SESSIONS) return end('All demo seats are taken right now. Please try again in a few minutes.');

    active++;
    const started = Date.now();
    const log = createWriteStream(join(dataDir, 'sessions', `${new Date().toISOString().slice(0, 19).replaceAll(':', '-')}-${randomUUID().slice(0, 8)}.jsonl`));
    log.on('error', (error) => console.error('session log:', error.message));
    const session = new Session(socket, {
      browser, client, budget, crmUrls: CRM_URLS, model,
      onEvent: (event) => {
        log.write(toLogLine(event) + '\n');
        options.onEvent?.(event);
      },
    });
    const watch = setInterval(() => {
      budget.save();
      if (budget.exhausted) end('The demo has reached its limit for today. Please come back tomorrow.');
      else if (Date.now() - session.lastActivity > IDLE_MS) end('The session ended because it was idle. Reload to start again.');
      else if (Date.now() - started > MAX_MS) end('The demo session reached its time limit. Reload to start again.');
    }, 5000);
    socket.on('close', async () => {
      clearInterval(watch);
      budget.save();
      await session.close();
      log.end();
      active--;
    });
    try {
      await session.start();
    } catch (error) {
      console.error('session failed to start:', String(error).split('\n')[0]);
      end('The EspoCRM demo is not responding right now. Please try again in a minute.');
    }
  });

  await new Promise<void>((resolve) => http.listen(options.port, accessCode ? undefined : 'localhost', resolve));
  // Without its browser the server is useless: exit and let Docker restart it.
  browser.on('disconnected', () => { if (http.listening) process.exit(1); });
  return {
    port: (http.address() as AddressInfo).port,
    close: async () => {
      http.close();
      sockets.clients.forEach((s) => s.terminate());
      budget.save();
      await browser.close();
    },
  };
}

function sameText(a: string, b: string): boolean {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const accessCode = process.env.ACCESS_CODE;
  if (process.env.NODE_ENV === 'production' && (accessCode ?? '').length < 16) throw new Error('Set ACCESS_CODE to at least 16 characters.');
  const server = await startServer({
    port: Number(process.env.PORT ?? 3000),
    dataDir: process.env.DATA_DIR ?? 'logs',
    dailyBudget: Number(process.env.DAILY_BUDGET_USD ?? 5),
    accessCode,
  });
  console.log(`Listening on port ${server.port}${accessCode ? '; visitors need the access code' : `: http://localhost:${server.port}`}`);
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => void server.close().finally(() => process.exit(0)));
}
