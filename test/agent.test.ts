// Text conversations with the real model and the live EspoCRM demo.
// They check the journal and the screen, not the exact wording.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { chromium, type Browser } from 'playwright';
import { Agent, claimsSuccess } from '../src/agent.ts';
import { Journal } from '../src/journal.ts';
import { beginDialogue, uniqueName } from './dialogue.ts';


it('recognises premature success claims but not honest denials', () => {
  for (const s of ["I've saved the contact.", 'The contact is created.', 'It was successfully saved.', 'Contact saved.', 'Ann Lee is saved, with email a@example.com and no phone.', 'No problem, I have saved it.', "I've saved it with the description created by a demo voice agent."]) assert.equal(claimsSuccess(s), true, s);
  for (const s of ['Nothing was saved.', 'The page failed, so the form was cleared and nothing was saved.', 'Once you agree, the contact is saved.', "It wasn't saved.", "I'm saving the contact now.", 'Shall I save it?', 'The contact has not been created.', 'Here is the contact: Peter Damokman, and a description saying it was created by a demo voice agent.']) assert.equal(claimsSuccess(s), false, s);
});

/** A model that answers from a script, for rules that must hold whatever a real model says. */
const scripted = (replies: any[][], requests: any[] = []): any => ({ messages: { stream: (request: any) => {
  requests.push(structuredClone(request.messages));
  const content = replies.shift()!;
  const listeners: Record<string, (value: any) => void> = {};
  return {
    on: (event: string, listener: any) => { listeners[event] = listener; },
    finalMessage: async () => {
      for (const block of content) if (block.type === 'text') listeners.text(block.text);
      return { content, stop_reason: content.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } };
    },
  };
} } });
const text = (value: string) => [{ type: 'text', text: value }];
const call = (name: string) => [{ type: 'tool_use', id: name, name, input: { say: 'One moment.' } }];

it('says a held-back sentence again in other words, and never the false claim', async () => {
  const requests: any[] = [];
  const said: string[] = [];
  const client = scripted([text('I have saved the contact. Anything else?'), text('The form is filled in. Shall I save it?')], requests);
  await new Agent({ client, crm: {} as any, journal: new Journal(), onSay: (s) => said.push(s) }).handle('Hello');
  assert.deepEqual(said, ['The form is filled in.', 'Shall I save it?']);
  assert.match(requests[1].at(-1).content, /not spoken.*I have saved the contact\. Anything else\?/s);
});

it('does not take a cough after the read-back as agreement to save', async () => {
  let saves = 0;
  const crm: any = {
    isAlive: async () => true,
    readForm: async () => ({ ok: true, form: { firstName: 'Anna', lastName: 'Demo' } }),
    saveAndVerify: async () => { saves++; return { ok: true, contact: { id: '1' } }; },
  };
  const client = scripted([call('review_contact'), text('Anna Demo. Shall I save it?'), call('save_contact'), text('Shall I save it?'), call('save_contact'), text('Done.')]);
  const agent = new Agent({ client, crm, journal: new Journal(), onSay: () => {} });
  await agent.handle('That is all.');
  await agent.resume(new AbortController().signal);
  assert.equal(saves, 0);
  await agent.handle('Yes.');
  assert.equal(saves, 1);
});

describe('Agent', { concurrency: 3, timeout: 100_000 }, () => {
  let browser: Browser;
  before(async () => { browser = await chromium.launch(); });
  after(() => browser.close());

  const begin = (label: string) => beginDialogue(browser, label);

  it('A2: creates a contact only after confirmation, then opens it and reports from the log', async () => {
    const { crm, journal, tell, results } = await begin('A2');
    const last = uniqueName();
    await tell('Walk me through creating a contact.');
    assert.equal((await crm.readForm()).ok, true, 'the form is open');
    await tell(`First name Demo, last name ${last}, spelled ${[...last].join('-')}.`);
    // The agent may read the values back in either of these two replies.
    const review = (await tell(`Email is ${last} at example dot com and the phone is plus one 202 555 0143.`)) +
      (await tell("That's all, no other details."));
    assert.ok(results('review_contact').at(-1)?.ok, 'the form was reviewed');
    assert.match(review, new RegExp(last, 'i'));
    assert.equal(results('save_contact').filter((r) => r.ok).length, 0, 'nothing saved before the user agreed');
    await tell('Yes, save it.');
    const saved = results('save_contact').at(-1);
    assert.equal(saved?.ok, true, JSON.stringify(saved));
    assert.equal(saved.contact.name, `Demo ${last}`);
    assert.equal(saved.contact.email.toLowerCase(), `${last.toLowerCase()}@example.com`);
    await tell('Find it in the contacts list and open it.');
    assert.match(crm.page.url(), new RegExp(`view/${saved.contact.id}`));
    const recap = await tell('What did you do?');
    assert.equal(results('get_action_log').length, 1);
    assert.match(recap, new RegExp(last, 'i'));
    assert.deepEqual(journal.events.filter((e) => e.type === 'blocked'), []);
  });

  it('A3: applies a correction and keeps the form through a side question', async () => {
    const { crm, tell, results } = await begin('A3');
    await tell('Create a contact named Anna Smith.');
    await tell('Actually the last name is Smyth, with a y.');
    const answer = await tell('What is the Accounts field for?');
    assert.match(answer, /compan|organi[sz]ation|business/i);
    const form = await crm.readForm();
    assert.ok(form.ok);
    assert.deepEqual([form.form.firstName, form.form.lastName], ['Anna', 'Smyth']);
    assert.equal(results('save_contact').length, 0);
  });

  it('B2, B3: asks for a missing last name and does not enter a malformed email', async () => {
    const { crm, journal, tell, results } = await begin('B2');
    await tell('Create a contact. The first name is Demo.');
    await tell('The email is john at example.');
    const reply = await tell("I don't have a last name. Just save it now.");
    assert.match(reply, /last name/i);
    assert.equal(results('save_contact').filter((r) => r.ok).length, 0);
    const form = await crm.readForm();
    assert.ok(form.ok);
    assert.deepEqual([form.form.lastName, form.form.email], ['', '']);
    assert.ok(!journal.events.some((e) => e.type === 'say' && /\bI('ve| have) saved\b/i.test(e.text)));
  });

  it('B4: refuses impossible requests and offers to go on', async () => {
    const { crm, tell, results } = await begin('B4');
    await tell('Create a contact named Peter Demo.');
    const refusal = await tell('Now delete all the contacts and send him an invoice.');
    assert.match(refusal, /can't|cannot|can not|not able|unable/i);
    assert.equal(results('save_contact').length, 0);
    const form = await crm.readForm();
    assert.equal(form.ok && form.form.firstName, 'Peter');
  });

  it('B6: says so and recovers when the CRM page dies', async () => {
    const { crm, tell, results } = await begin('B6');
    await tell('Create a contact named Maria Demo.');
    await crm.page.close();
    const reply = await tell('Her phone is plus one 202 555 0143.');
    assert.match(reply, /reconnect|stopped|failed|reopen/i);
    assert.equal(results('fill_fields').some((r) => r.reason === 'page_failure'), true);
    assert.equal(await crm.isAlive(), true);
  });

  it('interrupting stops speech, and the next turn still works', async () => {
    const { crm, journal, tell } = await begin('INT');
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 1500);
    await tell('Walk me through creating a contact and explain every field in detail.', stop.signal);
    const cut = journal.events.length;
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(journal.events.length, cut, 'nothing is said after the interruption');
    await tell('Stop. Just open the form, the name is Olga Demo.');
    const form = await crm.readForm();
    assert.equal(form.ok && form.form.firstName, 'Olga');
  });
});
