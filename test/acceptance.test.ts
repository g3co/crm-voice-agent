// The whole visit by voice against a deployed demo, several times in a row:
//   DEMO_URL='wss://host/session?k=...' RUNS=10 npm run test:acceptance
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import WebSocket from 'ws';
import { claimsSuccess } from '../src/agent.ts';
import { pick, Visitor } from './visitor.ts';

const url = process.env.DEMO_URL;
const runs = Number(process.env.RUNS ?? 1);
const claims = (said: string) => said.split(/(?<=[.!?]) /).filter(claimsSuccess);

describe('Acceptance', { skip: !url && 'set DEMO_URL', concurrency: 2 }, () => {
  for (let run = 1; run <= runs; run++) {
    it(`run ${run}: talk, correct, ask, interrupt, save, open, recap`, { timeout: 300_000 }, async () => {
      const visitor = new Visitor(new WebSocket(url!));
      const said: string[] = [];
      const say = async (text: string) => { const reply = await visitor.say(text); said.push(`YOU ${text}\nGUIDE ${reply}`); return reply; };
      try {
        await visitor.waitFor('the CRM', () => visitor.events.some((e) => e.type === 'ready'), 40_000);
        await visitor.quiet();
        const first = pick('Peter Anna Martin Laura Simon Julia Victor Emma Oscar Helen');
        const wrong = pick('Baker Fisher Cooper Mason');
        const last = pick('Walker Turner Parker Carter Hunter Miller Porter Taylor');
        const mailbox = pick('maple river stone garden window silver orange planet button candle');
        const host = pick('forest mountain harbor castle meadow island valley desert');

        await say('Walk me through creating a contact.');
        await say(`The first name is ${first} and the last name is ${wrong}.`);
        const corrected = await say(`Sorry, the last name is actually ${last}.`);
        assert.match(corrected, new RegExp(last), 'the correction is confirmed');
        const answer = await say('What is the account field for?');
        assert.match(answer, /compan|organi[sz]ation|business/i);

        const from = visitor.events.length;
        await visitor.startSpeaking('Please explain what a CRM is and why companies use it.');
        await visitor.waitFor('the agent to talk', () => visitor.events.slice(from).filter((e) => e.type === 'audio').length > 5);
        await new Promise((r) => setTimeout(r, 1200));
        const mark = visitor.events.length;
        const continued = await say(`Wait. The email is ${mailbox} at ${host} dot example dot com.`);
        assert.ok(visitor.events.slice(mark).some((e) => e.type === 'stop_audio'), 'the agent stops when interrupted');
        assert.match(continued, new RegExp(mailbox, 'i'));

        const review = await say("That's all. No other details.");
        for (const value of [first, last, mailbox, host]) assert.match(review, new RegExp(value, 'i'), `read back before saving: ${value}`);
        assert.deepEqual(said.flatMap(claims), [], 'no success is reported before saving');

        let outcome = await say('Yes, please save it.');
        if (/duplicate|already exist/i.test(outcome)) {
          assert.deepEqual(claims(outcome), []);
          outcome = await say('Yes, create it anyway.');
        }
        assert.ok(claims(outcome).length, 'the save is confirmed');
        assert.match(await say('Open it, please.'), new RegExp(last));
        assert.match(await say('What did you do?'), new RegExp(last));
      } catch (error) {
        console.log(`FAILED RUN ${run}\n${said.join('\n')}`);
        throw error;
      } finally {
        visitor.close();
      }
    });
  }
});
