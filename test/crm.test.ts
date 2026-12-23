// Runs against the live public EspoCRM demo. Creates one marked contact per run.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { chromium, type Browser } from 'playwright';
import { Crm } from '../src/crm.ts';

const URLS = process.env.CRM_URL?.split(',') ?? ['https://demo.us.espocrm.com/', 'https://demo.eu.espocrm.com/'];
const MARK = 'Created by a demo voice agent (automated test).';
// Letters only, unique per run, so the duplicate check never fires by accident.
const uniqueName = () => 'Test' + [...Date.now().toString()].map((d) => 'abcdefghij'[+d]).join('');

describe('Crm', { concurrency: 3, timeout: 60_000 }, () => {
  let browser: Browser;
  before(async () => { browser = await chromium.launch(); });
  after(() => browser.close());

  const openForm = async () => {
    const crm = new Crm(await browser.newContext({ viewport: { width: 1280, height: 800 } }), URLS);
    await crm.start();
    assert.equal((await crm.openCreateContact()).ok, true);
    return crm;
  };

  it('creates a contact, verifies the record, finds it and warns about a duplicate', async () => {
    const crm = await openForm();
    const lastName = uniqueName();
    const fill = async () => {
      for (const [field, value] of [['firstName', 'Demo'], ['lastName', lastName], ['email', `${lastName.toLowerCase()}@example.com`], ['phone', '+1 202 555 0143'], ['description', MARK]] as const) {
        const set = await crm.setField(field, value);
        assert.equal(set.ok, true, JSON.stringify(set));
      }
    };
    await fill();
    const saved = await crm.saveAndVerify();
    assert.ok(saved.ok, JSON.stringify(saved));
    assert.equal(saved.contact.name, `Demo ${lastName}`);

    // The record is already on screen after a save: opening it must not wait for a reload.
    const reopenedAt = Date.now();
    assert.deepEqual(await crm.openRecord(saved.contact.id), saved);
    assert.ok(Date.now() - reopenedAt < 3000, 'reopened at once');

    const found = await crm.findContact(lastName);
    assert.ok(found.ok, JSON.stringify(found));
    assert.deepEqual(found.contacts.map((c) => c.id), [saved.contact.id]);
    const opened = await crm.openRecord(saved.contact.id);
    assert.ok(opened.ok);
    assert.deepEqual(opened.contact, saved.contact);

    await crm.openCreateContact();
    await fill();
    const again = await crm.saveAndVerify();
    assert.equal(!again.ok && again.reason, 'duplicate', JSON.stringify(again));
    assert.equal((await crm.resolveDuplicate(false)).ok, true);
    const form = await crm.readForm();
    assert.equal(form.ok && form.form.lastName, lastName);
  });

  it('reports the validation error when the last name is empty', async () => {
    const crm = await openForm();
    await crm.setField('firstName', 'Demo');
    const saved = await crm.saveAndVerify();
    assert.ok(!saved.ok);
    assert.equal(saved.reason, 'validation');
    assert.match(saved.message, /Last Name is required/);
  });

  it('corrects a field, keeps the others and rejects a malformed email', async () => {
    const crm = await openForm();
    await crm.setField('firstName', 'Anna');
    await crm.setField('lastName', 'Smith');
    assert.deepEqual(await crm.setField('lastName', 'Smyth'), { ok: true, field: 'lastName', value: 'Smyth' });
    const bad = await crm.setField('email', 'john at example');
    assert.equal(!bad.ok && bad.reason, 'invalid_value');
    const read = await crm.readForm();
    assert.ok(read.ok);
    assert.deepEqual(read.form, { firstName: 'Anna', lastName: 'Smyth', email: '', phone: '', account: '', description: '' });
  });

  it('picks only an exact account match and replaces the previous one', async () => {
    const crm = await openForm();
    const miss = await crm.setField('account', 'a');
    assert.ok(!miss.ok);
    assert.equal(miss.reason, 'no_match');
    assert.ok(miss.options?.length, 'the demo should suggest some accounts');
    const first = await crm.setField('account', miss.options[0]);
    assert.ok(first.ok, JSON.stringify(first));
    const other = await crm.setField('account', 'e');
    const next = !other.ok && other.options?.find((o) => o !== first.value);
    if (next) {
      const second = await crm.setField('account', next);
      assert.ok(second.ok, JSON.stringify(second));
      assert.equal(second.value, next);
    }
  });

  it('recovers after the CRM page is closed', async () => {
    const crm = await openForm();
    await crm.page.close();
    await crm.start();
    assert.equal((await crm.openCreateContact()).ok, true);
  });
});
