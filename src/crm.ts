// Drives the real EspoCRM interface with Playwright.
// Rule for every method: act, then read the page back, and report what the page
// shows. A click that did not throw is never treated as success.

import type { BrowserContext, Page } from 'playwright';

export const FIELDS = ['firstName', 'lastName', 'email', 'phone', 'account', 'description'] as const;
export type Field = (typeof FIELDS)[number];
export type ContactValues = Record<Field, string>;

export type Failure = {
  ok: false;
  reason: 'invalid_value' | 'no_match' | 'not_on_form' | 'validation' | 'duplicate' | 'mismatch' | 'not_confirmed';
  message: string;
  options?: string[];
};
export type Result<T> = ({ ok: true } & T) | Failure;
export type ContactRow = { id: string; name: string; summary: string };
export type SavedContact = { id: string; name: string; email: string; phone: string; account: string; description: string };

const INPUTS: Record<Exclude<Field, 'account'>, string> = {
  firstName: 'input[data-name="firstName"]',
  lastName: 'input[data-name="lastName"]',
  email: '.cell[data-name="emailAddress"] input[type="email"]',
  phone: '.cell[data-name="phoneNumber"] input.phone-number',
  description: 'textarea[data-name="description"]',
};
const ACCOUNT_CELL = '.cell[data-name="accounts"]';
const SAVE = 'button[data-action="save"]:visible';
const DUPLICATE_DIALOG = '.modal-dialog:has(button[data-name="save"]):visible';

const clean = (s: string) => s.replace(/\s+/g, ' ').trim();
const digits = (s: string) => s.replace(/\D/g, '');

export class Crm {
  page!: Page;
  private crashed = false;
  /** Called with every new page, e.g. to stream its picture. */
  onPage: (page: Page) => Promise<void> = async () => {};

  private baseUrl: string;

  /** Several URLs are mirrors of the same demo; the next one is used if one stalls. */
  constructor(private context: BrowserContext, private urls: string[]) {
    this.baseUrl = urls[0];
  }

  /** Opens a fresh page and logs in. Also used to recover after a crash. */
  async start(): Promise<void> {
    await this.page?.close().catch(() => {});
    this.page = await this.context.newPage();
    this.page.setDefaultTimeout(8000);
    this.crashed = false;
    this.page.on('crash', () => { this.crashed = true; });
    await this.onPage(this.page);
    // The public demo occasionally stalls while loading, so retry quickly.
    for (let attempt = 1; ; attempt++) {
      this.baseUrl = this.urls[(attempt - 1) % this.urls.length];
      try {
        await this.page.goto(this.baseUrl, { waitUntil: 'commit' });
        await this.page.locator('#btn-login, #navbar').first().waitFor({ state: 'attached' });
        break;
      } catch (error) {
        if (attempt === 4) throw error;
      }
    }
    if (await this.page.locator('#btn-login').count()) await this.page.click('#btn-login');
    await this.page.locator('#navbar').waitFor({ state: 'attached' });
  }

  /** False when the page is closed, crashed, or thrown back to the login screen. */
  async isAlive(): Promise<boolean> {
    if (this.crashed || this.page.isClosed()) return false;
    return this.page.locator('#navbar').waitFor({ state: 'attached', timeout: 1500 }).then(() => true, () => false);
  }

  async openContacts(): Promise<Result<{ url: string }>> {
    await this.goTo('#Contact');
    await this.page.locator('a[href="#Contact/create"]:visible').first().waitFor();
    return { ok: true, url: this.page.url() };
  }

  async openCreateContact(): Promise<Result<{ form: ContactValues }>> {
    await this.openContacts();
    await this.page.locator('a[href="#Contact/create"]:visible').first().click();
    await this.page.locator(INPUTS.lastName).waitFor();
    return { ok: true, form: await this.readFormValues() };
  }

  async setField(field: Field, value: string): Promise<Result<{ field: Field; value: string }>> {
    if (!(await this.isOnForm())) return notOnForm();
    value = clean(value);
    const problem = checkFormat(field, value);
    if (problem) return { ok: false, reason: 'invalid_value', message: problem };
    if (field === 'account') return this.setAccount(value);

    const input = this.page.locator(INPUTS[field]);
    await input.fill(value);
    await input.blur();
    const actual = await input.inputValue();
    if (!sameValue(field, actual, value)) {
      return { ok: false, reason: 'mismatch', message: `The ${field} field shows "${actual}" instead of "${value}".` };
    }
    return { ok: true, field, value: actual };
  }

  async readForm(): Promise<Result<{ form: ContactValues }>> {
    if (!(await this.isOnForm())) return notOnForm();
    return { ok: true, form: await this.readFormValues() };
  }

  /**
   * Clicks Save and succeeds only when the saved record is on screen and its
   * values equal what the form held just before the click.
   */
  async saveAndVerify(): Promise<Result<{ contact: SavedContact }>> {
    if (!(await this.isOnForm())) return notOnForm();
    const expected = await this.readFormValues();
    await this.page.locator(SAVE).first().click();
    return this.waitForSaveOutcome(expected);
  }

  /** Answers EspoCRM's "might already exist" dialog. */
  async resolveDuplicate(createAnyway: boolean): Promise<Result<{ contact?: SavedContact }>> {
    const dialog = this.page.locator(DUPLICATE_DIALOG);
    if (!(await dialog.count())) {
      return { ok: false, reason: 'not_on_form', message: 'There is no duplicate warning on screen.' };
    }
    const expected = await this.readFormValues();
    await dialog.locator(`button[data-name="${createAnyway ? 'save' : 'cancel'}"]`).click();
    await dialog.waitFor({ state: 'hidden' });
    return createAnyway ? this.waitForSaveOutcome(expected) : { ok: true };
  }

  async findContact(query: string): Promise<Result<{ contacts: ContactRow[] }>> {
    await this.openContacts();
    const search = this.page.locator('input.text-filter:visible, input[data-name="textFilter"]:visible').first();
    await search.fill(query);
    // Wait for the list request that this search triggers; otherwise we could
    // read the rows of the previous, unfiltered list.
    const [response] = await Promise.all([
      this.page.waitForResponse((r) => /\/api\/v1\/Contact\?/.test(r.url()) && r.request().method() === 'GET'),
      search.press('Enter'),
    ]);
    await response.finished();
    await this.page.waitForTimeout(300); // let the list render
    const contacts = await this.page.locator('.list tr.list-row').evaluateAll((rows) =>
      rows.map((row) => ({
        id: (row as HTMLElement).dataset.id ?? '',
        name: (row.querySelector('a.link') as HTMLElement | null)?.innerText.trim() ?? '',
        summary: (row as HTMLElement).innerText.replace(/\s+/g, ' ').trim(),
      })),
    );
    if (!contacts.length) return { ok: false, reason: 'no_match', message: `No contact matches "${query}".` };
    return { ok: true, contacts };
  }

  async openRecord(id: string): Promise<Result<{ contact: SavedContact }>> {
    // Already on screen, as it is right after a save: the CRM will not load it again.
    if (new URL(this.page.url()).hash.startsWith(`#Contact/view/${id}`)) {
      await this.waitForRecord(id);
      return { ok: true, contact: await this.readRecord() };
    }
    // Opened from a list, a record is first drawn from the list's partial data
    // (no description yet). Only trust it once the full record has loaded.
    const loaded = this.page.waitForResponse((r) => r.url().includes(`/api/v1/Contact/${id}`) && r.request().method() === 'GET');
    loaded.catch(() => {}); // awaited below; avoids an unhandled rejection if a click fails first
    const link = this.page.locator(`.list tr.list-row[data-id="${id}"] a.link`).first();
    if (await link.isVisible()) await link.click();
    else await this.goTo(`#Contact/view/${id}`);
    await (await loaded).finished();
    await this.waitForRecord(id);
    return { ok: true, contact: await this.readRecord() };
  }

  // --- internals ---

  private async goTo(hash: string): Promise<void> {
    const link = this.page.locator(`#navbar a.nav-link[href="${hash}"]:visible`).first();
    if (await link.count()) await link.click();
    else await this.page.goto(new URL(hash, this.baseUrl).href, { waitUntil: 'commit' });

    // Leaving a half-filled form makes EspoCRM ask for confirmation.
    const leave = this.page.locator('.modal-dialog:visible', { hasText: 'leave the form' });
    if (await leave.waitFor({ timeout: 300 }).then(() => true, () => false)) {
      await leave.getByRole('button', { name: 'Yes' }).click();
    }
  }

  private isOnForm(): Promise<boolean> {
    return this.page.locator(INPUTS.lastName).isVisible();
  }

  private async readFormValues(): Promise<ContactValues> {
    const read = (field: Exclude<Field, 'account'>) => this.page.locator(INPUTS[field]).inputValue();
    const accounts = await this.page.locator(`${ACCOUNT_CELL} .link-container [data-id] .link-item-name, ${ACCOUNT_CELL} .link-container > [data-id]`).allInnerTexts();
    return {
      firstName: await read('firstName'),
      lastName: await read('lastName'),
      email: await read('email'),
      phone: await read('phone'),
      account: clean(accounts[0] ?? ''),
      description: await read('description'),
    };
  }

  private async setAccount(name: string): Promise<Result<{ field: Field; value: string }>> {
    const cell = this.page.locator(ACCOUNT_CELL);
    const input = cell.locator('input[type="text"]:not(.role)').last();
    await input.fill('');
    await input.pressSequentially(name, { delay: 30 });

    // Suggestions refresh while typing: wait for an exact match, then give up
    // and offer whatever is listed. Never pick a similar name silently.
    const suggestions = this.page.locator('.autocomplete-suggestion:visible');
    let options: string[] = [];
    for (let i = 0; i < 15; i++) {
      options = (await suggestions.allInnerTexts()).map(clean);
      const match = options.findIndex((o) => o.toLowerCase() === name.toLowerCase());
      if (match >= 0) {
        const chosen = options[match];
        const old = cell.locator('[data-action="clearLink"]');
        await suggestions.nth(match).click();
        while ((await old.count()) > 1) await old.first().click(); // replace, do not add
        const value = (await this.readFormValues()).account;
        if (value !== chosen) {
          return { ok: false, reason: 'mismatch', message: `The Accounts field shows "${value}" instead of "${chosen}".` };
        }
        return { ok: true, field: 'account', value };
      }
      await this.page.waitForTimeout(200);
    }
    await input.fill('');
    return { ok: false, reason: 'no_match', message: `There is no account named exactly "${name}".`, options };
  }

  private async waitForSaveOutcome(expected: ContactValues): Promise<Result<{ contact: SavedContact }>> {
    const { page } = this;
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      await page.waitForTimeout(150);

      const dialog = page.locator(DUPLICATE_DIALOG);
      if (await dialog.count()) {
        return { ok: false, reason: 'duplicate', message: clean(await dialog.innerText()) };
      }
      const id = page.url().match(/#Contact\/view\/(\w+)/)?.[1];
      if (id) {
        await this.waitForRecord(id);
        const contact = await this.readRecord();
        const wrong = differences(expected, contact);
        if (wrong.length) {
          return { ok: false, reason: 'mismatch', message: `Saved, but these values differ: ${wrong.join('; ')}` };
        }
        return { ok: true, contact };
      }
      if (await page.locator('.cell.has-error').count()) {
        const texts = await page.locator('.popover:visible, .alert-danger:visible').allInnerTexts();
        return { ok: false, reason: 'validation', message: texts.map(clean).join('. ') || 'The form has an invalid field.' };
      }
    }
    // Do not click Save again here: the first click may still go through.
    return { ok: false, reason: 'not_confirmed', message: 'The CRM did not confirm the save in time. It may or may not have been saved.' };
  }

  /**
   * The URL changes to #Contact/view/<id> before the record is drawn, while the
   * old form is still on screen. So wait for the record's own Edit button.
   */
  private async waitForRecord(id: string): Promise<void> {
    await this.page.waitForURL((url) => url.hash.startsWith(`#Contact/view/${id}`));
    await this.page.locator(INPUTS.lastName).waitFor({ state: 'detached' });
    await this.page.locator('button[data-action="edit"]:visible, a[data-action="edit"]:visible').first().waitFor();
    await this.page.locator('.cell[data-name="emailAddress"] .field').waitFor();
  }

  /** Reads the record until two reads in a row agree, so a redraw is not misread. */
  private async readRecord(): Promise<SavedContact> {
    let previous = await this.readRecordOnce();
    for (let i = 0; i < 10; i++) {
      await this.page.waitForTimeout(200);
      const current = await this.readRecordOnce();
      if (JSON.stringify(current) === JSON.stringify(previous)) return current;
      previous = current;
    }
    throw new Error('The contact record keeps changing on screen.');
  }

  private async readRecordOnce(): Promise<SavedContact> {
    const text = async (name: string) => {
      const value = clean(await this.page.locator(`.detail .cell[data-name="${name}"] .field`).first().innerText());
      return value === 'None' ? '' : value;
    };
    return {
      id: this.page.url().match(/view\/(\w+)/)?.[1] ?? '',
      name: await text('name'),
      email: await text('emailAddress'),
      // The cell also shows the number's type, e.g. "+1 202 555 0143 Mobile".
      phone: clean((await text('phoneNumber')).match(/\+?[\d\s().-]+/)?.[0] ?? ''),
      account: await text('accounts'),
      description: await text('description'),
    };
  }
}

function notOnForm(): Failure {
  return { ok: false, reason: 'not_on_form', message: 'The new contact form is not open.' };
}

function checkFormat(field: Field, value: string): string | null {
  if (field === 'email' && value && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value)) {
    return `"${value}" is not a valid email address.`;
  }
  if (field === 'phone' && value && !/^\+?[\d\s().-]{7,}$/.test(value)) {
    return `"${value}" is not a valid phone number.`;
  }
  return null;
}

function sameValue(field: Field, a: string, b: string): boolean {
  return field === 'phone' ? digits(a) === digits(b) : clean(a) === clean(b);
}

function differences(form: ContactValues, saved: SavedContact): string[] {
  const wrong: string[] = [];
  const check = (label: string, same: boolean, want: string, got: string) => {
    if (!same) wrong.push(`${label}: expected "${want}", the record shows "${got}"`);
  };
  const name = clean(`${form.firstName} ${form.lastName}`);
  check('name', saved.name === name, name, saved.name);
  check('email', saved.email.toLowerCase() === form.email.toLowerCase(), form.email, saved.email);
  check('phone', digits(saved.phone) === digits(form.phone), form.phone, saved.phone);
  check('account', saved.account === form.account, form.account, saved.account);
  check('description', saved.description === clean(form.description), form.description, saved.description);
  return wrong;
}
