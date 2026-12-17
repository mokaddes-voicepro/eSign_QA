import type { APIRequestContext } from '@playwright/test';
import { test, expect } from '../../src/fixtures/test';
import { env } from '../../src/config/env';
import { API } from '../../src/helpers/api';
import { KNOWN_BUGS, expectOpenBugsToFail, knownBug } from '../../src/helpers/bugs';
import { findMail } from '../../src/helpers/mailbox';
import { requireEnv } from '../../src/helpers/precondition';
import { SIGN_API, createSentEnvelope, deleteEnvelope, issueSigningToken, type SecurityEnvelope } from '../../src/helpers/security';
import { waitForHydration } from '../../src/helpers/wait';

/*
 * Notifications and their e-mails, on REAL envelopes — ACC-024, ACC-025, ACC-026.
 *
 * beforeAll sends TWO envelopes (two signature requests) to a +alias of the test account's own
 * mailbox: one is viewed, signed and completed, the other is declined. The tests then compare the
 * notifications centre and the mailbox with what happened. afterAll deletes the envelopes and the
 * notifications they caused. The mailbox is opened read-only (src/helpers/mailbox.ts).
 *
 * Runs in the serial `chromium-account` project (@data: writes to the live workspace).
 */
type Notification = { id: string; title: string; detail: string; tone: string; target_id: string };
type Preference = { event_key: string; label: string; enabled: boolean };

test.describe('Notifications · in-app and by e-mail @data', () => {
  /* Every attempt would send two more envelopes. */
  test.describe.configure({ retries: 0 });

  const stamp = Date.now();
  const SIGNED = `QA Notify signed ${stamp}`;
  const DECLINED = `QA Notify declined ${stamp}`;
  const envelopes: SecurityEnvelope[] = [];
  let sender: APIRequestContext;
  let signer: APIRequestContext;

  const own = async (): Promise<Notification[]> => {
    const feed = (await (await sender.get(`${API.notifications}?limit=100`)).json()) as { items: Notification[] };
    return feed.items.filter((n) => envelopes.some((e) => e.id === n.target_id));
  };
  const owner = () => env.user.email.toLowerCase();

  test.beforeAll(async ({ playwright }) => {
    test.setTimeout(240_000);
    requireEnv('GMAIL_USER', 'read the notification e-mails (read-only)');
    requireEnv('GMAIL_APP_PASSWORD', 'read the notification e-mails (read-only)');
    sender = await playwright.request.newContext({ baseURL: env.baseUrl, storageState: env.authStatePath, timeout: 60_000 });
    /* The signer has no account: the link is the only credential. */
    signer = await playwright.request.newContext({ baseURL: env.baseUrl, storageState: { cookies: [], origins: [] }, timeout: 60_000 });

    const post = async (url: string, what: string, data?: object) => {
      const response = await signer.post(url, { data });
      expect(response.status(), `${what}: ${(await response.text()).slice(0, 160)}`).toBeLessThan(300);
    };
    const open = async (title: string): Promise<string> => {
      const envelope = await createSentEnvelope(sender, title, [{ tag: 'qa-notify', name: 'QA Notify Signer' }]);
      envelopes.push(envelope);
      const token = await issueSigningToken(sender, envelope.id, envelope.recipients[0].id);
      await post(SIGN_API.consent(token), 'accept the e-sign disclosure');
      await post(SIGN_API.viewed(token), 'view the document');
      return token;
    };

    const signed = await open(SIGNED);
    const { fields } = (await (await signer.get(SIGN_API.session(signed))).json()) as { fields: { id: string; type: string }[] };
    for (const f of fields.filter((x) => x.type === 'signature')) {
      await post(SIGN_API.signature(signed, f.id), 'sign', { signature_type: 'typed', signature_text: 'QA Notify Signer' });
    }
    await post(SIGN_API.complete(signed), 'complete');

    await post(SIGN_API.decline(await open(DECLINED)), 'decline', { reason: 'QA notification check' });
  });

  test.afterAll(async () => {
    test.setTimeout(120_000);
    for (const n of sender ? await own() : []) await sender.delete(`${API.notifications}/${n.id}`);
    for (const e of envelopes) await deleteEnvelope(sender, e.id);
    await sender?.dispose();
    await signer?.dispose();
  });

  test('ACC-024 viewing, signing, completing and declining each create one notification', async ({ page }) => {
    const expected = [
      `Document completed · ${SIGNED}`,
      `Document declined · ${DECLINED}`,
      `Document viewed · ${DECLINED}`,
      `Document viewed · ${SIGNED}`,
      `Recipient signed · ${SIGNED}`,
    ];
    const actual = async () => (await own()).map((n) => `${n.title} · ${n.detail.includes(SIGNED) ? SIGNED : n.detail.includes(DECLINED) ? DECLINED : n.detail}`).sort();
    await expect.poll(actual, { message: 'notifications for the two test envelopes', timeout: 30_000 }).toEqual(expected);

    await page.goto('/notifications', { waitUntil: 'domcontentloaded' });
    await waitForHydration(page);
    await page.getByRole('searchbox', { name: 'Search notifications' }).fill(DECLINED);
    const row = page.getByRole('row').filter({ hasText: 'Document declined' }).filter({ hasText: DECLINED });
    await expect(row, 'the decline is listed in the notifications centre').toHaveCount(1);
  });

  /* Also the control for ACC-026: it proves that the site sends mail and that the mailbox can be read. */
  test('ACC-025 the signer is e-mailed the request and the completed document', async () => {
    test.setTimeout(180_000);
    const alias = envelopes[0].recipients[0].email.toLowerCase();
    const subjects = async () => [...(await findMail(SIGNED)), ...(await findMail(DECLINED))].filter((m) => m.to === alias && !m.spam).map((m) => m.subject).sort();
    await expect
      .poll(subjects, { message: 'e-mails to the signer', timeout: 150_000, intervals: [5_000] })
      .toEqual([`Completed: ${SIGNED}`, `Signature requested: ${DECLINED}`, `Signature requested: ${SIGNED}`]);
  });

  test('ACC-026 BUG-52 the account owner is e-mailed every event that is switched on', knownBug(KNOWN_BUGS.BUG52), async () => {
    expectOpenBugsToFail();
    test.setTimeout(180_000);
    const preferences = (await (await sender.get(API.notificationPreferences)).json()) as Preference[];
    const on = (key: string) => preferences.some((p) => p.event_key === key && p.enabled);
    /* One e-mail per event: the settings page says "Each event you switch on is emailed to you". */
    const expected = {
      [SIGNED]: ['document_viewed', 'document_signed', 'document_completed'].filter(on).length,
      [DECLINED]: ['document_viewed', 'document_declined'].filter(on).length,
    };
    const received = async () => {
      const count = async (title: string) => (await findMail(title)).filter((m) => m.to === owner() && !m.spam).length;
      return { [SIGNED]: await count(SIGNED), [DECLINED]: await count(DECLINED) };
    };
    await expect
      .poll(async () => Object.values(await received()).reduce((a, b) => a + b, 0), { message: 'notification e-mails to the account owner', timeout: 120_000, intervals: [10_000] })
      .toBeGreaterThanOrEqual(Object.values(expected).reduce((a, b) => a + b, 0));
    expect(await received(), 'e-mails per envelope').toEqual(expected);
  });
});
