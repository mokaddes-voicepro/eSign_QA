import type { APIRequestContext, Page } from '@playwright/test';
import { test, expect } from '../../src/fixtures/test';
import { API, allKeys } from '../../src/helpers/api';
import { env } from '../../src/config/env';
import { KNOWN_BUGS, expectOpenBugsToFail, knownBug } from '../../src/helpers/bugs';
import {
  SIGN_API,
  createSentEnvelope,
  decodedVariants,
  deleteEnvelope,
  issueSigningToken,
  type SecurityEnvelope,
} from '../../src/helpers/security';

/*
 * Signing-link (token) security on a REAL envelope — TOK-001…TOK-011 — plus upload
 * hardening (SEC-041). docs/TEST_CASES.md §17.
 *
 * beforeAll sends ONE envelope (one signature request) built from the fixed builder draft:
 *   A  "QA Signer A <payload>"  — Recipient 1 (Signature, Full Name, Date Signed, Checkbox)
 *   B  "QA Signer B"            — one required text field
 *   C  "QA Signer C"            — one required text field, e-mail OTP required
 * All three are +aliases of the test account's own mailbox, so the invitations only reach
 * that inbox. The title and A's name carry an XSS payload (TOK-010). afterAll voids, trashes
 * and permanently deletes the envelope. Signing links for tests are issued with "Copy link"
 * (resend?notify=false), which mails nothing and revokes the recipient's previous link.
 *
 * Runs in the serial `chromium-account` project (@data: writes to the live workspace).
 */
const XSS = `"><img src=x onerror="window.__xss=1">`;
const TITLE = `QA Security envelope ${XSS}`;

test.describe('Security · signing links @security @data', () => {
  let envelope: SecurityEnvelope;
  let sender: APIRequestContext;
  let signer: APIRequestContext;
  const [A, B, C] = [0, 1, 2];

  test.beforeAll(async ({ playwright }) => {
    test.setTimeout(180_000);
    sender = await playwright.request.newContext({ baseURL: env.baseUrl, storageState: env.authStatePath, timeout: 60_000 });
    /* The signer has no account and no cookies: the token is the only credential. */
    signer = await playwright.request.newContext({ baseURL: env.baseUrl, storageState: { cookies: [], origins: [] }, timeout: 60_000 });
    envelope = await createSentEnvelope(sender, TITLE, [
      { tag: 'qa-sec-a', name: `QA Signer A ${XSS}` },
      { tag: 'qa-sec-b', name: 'QA Signer B' },
      { tag: 'qa-sec-c', name: 'QA Signer C', otp: true },
    ]);
  });

  test.afterAll(async () => {
    test.setTimeout(120_000);
    if (envelope) await deleteEnvelope(sender, envelope.id);
    await sender?.dispose();
    await signer?.dispose();
  });

  const token = (who: number) => issueSigningToken(sender, envelope.id, envelope.recipients[who].id);

  test('TOK-001 signing tokens are long, URL-safe and unique per recipient and per issue', async () => {
    const tokens = [await token(A), await token(A), await token(B), await token(C)];
    for (const t of tokens) {
      expect(t, 'URL-safe characters only').toMatch(/^[A-Za-z0-9_-]+$/);
      expect(t.length, 'at least 43 URL-safe characters (≥ 256 bits)').toBeGreaterThanOrEqual(43);
    }
    expect(new Set(tokens).size, 'every issued token is different').toBe(tokens.length);
    /* No shared structure that would hint at a predictable generator (e.g. a common prefix). */
    const prefix = (a: string, b: string) => [...a].findIndex((ch, i) => ch !== b[i]);
    expect(Math.max(prefix(tokens[0], tokens[1]), prefix(tokens[2], tokens[3])), 'longest common prefix').toBeLessThan(6);
  });

  test('TOK-002 the sender-side API, audit trail and activity log never return a signing token', async () => {
    const t = await token(A);
    const sources: Record<string, string> = {
      document: await (await sender.get(API.document(envelope.id))).text(),
      recipients: await (await sender.get(`${API.document(envelope.id)}/recipients`)).text(),
      fields: await (await sender.get(`${API.document(envelope.id)}/fields`)).text(),
      library: await (await sender.get(API.documents)).text(),
      auditTrail: await (await sender.get('/api/proxy/me/audit-trail?limit=50')).text(),
      activityLog: await (await sender.get('/api/proxy/logs?limit=100', { timeout: 90_000 })).text(),
    };
    for (const [name, text] of Object.entries(sources)) expect(text.includes(t), `${name} contains the signing token`).toBe(false);
    const recipients = JSON.parse(sources.recipients);
    expect(allKeys(recipients).filter((k) => /token|secret|link|hash/i.test(k)), 'recipient records expose no token field').toEqual([]);
  });

  test('TOK-003 a link opens only its own recipient: no other signer\'s data, no writing their fields', async () => {
    const [a, b, c] = envelope.recipients;
    /* B fills in their field first, so there is private data of B's to leak. */
    const secret = `QA private value of B ${Date.now()}`;
    const tB = await token(B);
    expect((await signer.post(SIGN_API.consent(tB))).status(), 'B accepts the e-sign disclosure').toBeLessThan(300);
    const filled = await signer.post(SIGN_API.value(tB, b.requiredFieldId), { data: { value: secret } });
    expect(filled.status(), `B fills their field: ${(await filled.text()).slice(0, 120)}`).toBeLessThan(300);

    const tA = await token(A);
    expect((await signer.get(SIGN_API.session(tA))).status()).toBe(200);
    /* Fields are only listed once the signer has accepted the e-sign disclosure. */
    expect((await signer.post(SIGN_API.consent(tA))).status(), 'A accepts the e-sign disclosure').toBeLessThan(300);
    const body = await (await signer.get(SIGN_API.session(tA))).text();
    const json = JSON.parse(body) as { fields: { recipient_id: string }[] };
    expect(json.fields.length, 'A sees their own fields after consent').toBeGreaterThan(0);
    expect(new Set(json.fields.map((f) => f.recipient_id)), 'only A\'s own fields are editable').toEqual(new Set([a.id]));
    /* Other signers' field POSITIONS are shown (other_field_placements); their data never is. */
    expect(body.includes(secret), 'A\'s session contains the value B entered').toBe(false);
    for (const other of [b, c]) {
      expect(body.includes(other.email), `A's session shows ${other.name}'s e-mail`).toBe(false);
      expect(body.includes(other.name), `A's session shows ${other.name}'s name`).toBe(false);
    }

    const write = await signer.post(SIGN_API.value(tA, b.requiredFieldId), { data: { value: 'written by A' } });
    expect([400, 403, 404], `A writing B's field answered ${write.status()}`).toContain(write.status());
    const fields = (await (await sender.get(`${API.document(envelope.id)}/fields`)).json()) as { id: string; value: string | null }[];
    expect(fields.find((f) => f.id === b.requiredFieldId)?.value, 'B\'s field still holds what B entered').toBe(secret);
  });

  test('TOK-004 a signing token is not a login: it opens no app page and no sender API', async ({ browser }) => {
    const t = await token(B);
    const ctx = await browser.newContext({ storageState: { cookies: [], origins: [] } });
    try {
      const page = await ctx.newPage();
      await page.goto(`/sign/${t}`);
      await expect(page.getByText('Secure signing session'), 'the signing session opens').toBeVisible();
      const own = (await ctx.cookies()).filter((c) => c.domain.replace(/^\./, '').endsWith(new URL(env.baseUrl).hostname) && !c.name.startsWith('__stripe'));
      expect(own.map((c) => c.name), 'opening a link sets no session cookie').toEqual([]);
      for (const url of [API.me, API.document(envelope.id), API.documents, `${API.document(envelope.id)}/recipients`]) {
        const response = await ctx.request.get(url, { maxRedirects: 0 });
        expect([302, 303, 307, 401, 403], `GET ${url} with only a signing link`).toContain(response.status());
      }
      await page.goto('/overview');
      await expect(page, 'the signer is sent to sign-in, not into the sender\'s workspace').toHaveURL(/\/login\?next=/);
      /* The token in a header or as a bearer is not accepted by the sender API either. */
      const asBearer = await ctx.request.get(API.document(envelope.id), { headers: { Authorization: `Bearer ${t}`, 'x-embed-token': t }, maxRedirects: 0 });
      expect(asBearer.status(), 'token as a bearer/embed header').not.toBe(200);
    } finally {
      await ctx.close();
    }
  });

  test('TOK-005 the signing page keeps the token private: no cache, no storage, nothing to third parties', async ({ browser }) => {
    const t = await token(B);
    const ctx = await browser.newContext({ storageState: { cookies: [], origins: [] } });
    try {
      const page = await ctx.newPage();
      const leaks: string[] = [];
      const host = new URL(env.baseUrl).host;
      page.on('request', (r) => {
        if (new URL(r.url()).host === host) return;
        const seen = decodedVariants(`${r.url()}\n${r.postData() ?? ''}\n${r.headers()['referer'] ?? ''}`);
        if (seen.includes(t) || seen.includes(t.slice(0, 20))) leaks.push(`${r.method()} ${new URL(r.url()).host}${new URL(r.url()).pathname}`);
      });
      const response = await page.goto(`/sign/${t}`);
      /* B may already have accepted the disclosure (TOK-003); then the document opens directly. */
      const agree = page.getByRole('button', { name: 'Agree and review document' });
      const finish = page.getByRole('button', { name: 'Finish' });
      await expect(agree.or(finish)).toBeVisible({ timeout: 30_000 });
      if (await agree.isVisible()) {
        await page.getByRole('checkbox').first().check();
        await agree.click();
      }
      await expect(finish).toBeVisible({ timeout: 30_000 });
      await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => undefined);

      const h = response!.headers();
      expect(h['cache-control'] ?? '', 'the signing page is not cached').toMatch(/no-store/);
      expect(/frame-ancestors 'none'/.test(h['content-security-policy'] ?? '') || h['x-frame-options'] === 'DENY', 'cannot be framed').toBe(true);
      expect(h['referrer-policy'] ?? '').toMatch(/strict-origin|no-referrer|same-origin/);
      expect(leaks, 'third-party requests carrying the token (URL, body or Referer)').toEqual([]);

      const client = await page.evaluate(() => JSON.stringify({ ls: { ...localStorage }, ss: { ...sessionStorage }, cookie: document.cookie }));
      expect(client.includes(t), 'token in localStorage, sessionStorage or document.cookie').toBe(false);
      const external = await page.locator('a[href^="http"]').evaluateAll((as) => as.map((a) => (a as HTMLAnchorElement).href));
      expect(external.filter((href) => new URL(href).host !== host && href.includes(t.slice(0, 20))), 'outbound links carrying the token').toEqual([]);
    } finally {
      await ctx.close();
    }
  });

  test('TOK-011 BUG-50 the signer API (document, PDF) is sent with no-store and the security headers', knownBug(KNOWN_BUGS.BUG50), async () => {
    expectOpenBugsToFail();
    const t = await token(B);
    expect((await signer.post(SIGN_API.consent(t))).status()).toBeLessThan(300);
    const pdf = await signer.get(SIGN_API.pdf(t));
    expect(pdf.status()).toBe(200);
    expect(pdf.headers()['content-type']).toMatch(/^application\/pdf/);
    /* The sender's copy (/api/proxy/documents/{id}/pdf) has all of these; the signer's has none. */
    const missing: string[] = [];
    for (const [name, response] of [['signing session', await signer.get(SIGN_API.session(t))], ['signer PDF', pdf]] as const) {
      const h = response.headers();
      if (!/no-store|private/.test(h['cache-control'] ?? '')) missing.push(`${name}: Cache-Control no-store`);
      if (h['x-content-type-options'] !== 'nosniff') missing.push(`${name}: X-Content-Type-Options nosniff`);
      if (!h['strict-transport-security']) missing.push(`${name}: Strict-Transport-Security`);
    }
    expect(missing, 'headers missing on the signer API').toEqual([]);
  });

  test('TOK-006 issuing a new link revokes the previous one', async ({ browser }) => {
    const first = await token(B);
    expect((await signer.get(SIGN_API.session(first))).status(), 'the first link works').toBe(200);
    const second = await token(B);
    const revoked = await signer.get(SIGN_API.session(first));
    expect(revoked.status(), 'the replaced link is refused').toBe(403);
    expect(await revoked.text()).toMatch(/revoked|no longer|not valid/i);
    expect((await signer.post(SIGN_API.value(first, envelope.recipients[B].requiredFieldId), { data: { value: 'via old link' } })).status(), 'the replaced link cannot write').toBeGreaterThanOrEqual(400);
    expect((await signer.get(SIGN_API.session(second))).status(), 'the new link works').toBe(200);

    const ctx = await browser.newContext({ storageState: { cookies: [], origins: [] } });
    try {
      const page = await ctx.newPage();
      await page.goto(`/sign/${first}`);
      await expect(page.getByText(/not valid|revoked|no longer/i).first(), 'the page says the old link is dead').toBeVisible();
      await expect(page.getByRole('button', { name: 'Agree and review document' })).toHaveCount(0);
    } finally {
      await ctx.close();
    }
  });

  test('TOK-007 an OTP-protected link shows nothing until verified, and wrong codes lock it', async () => {
    const t = await token(C);
    const field = envelope.recipients[C].requiredFieldId;
    expect((await signer.get(SIGN_API.pdf(t))).status(), 'document PDF before OTP').toBe(403);
    const write = await signer.post(SIGN_API.value(t, field), { data: { value: 'before otp' } });
    expect(write.status(), 'field write before OTP').toBe(403);
    expect(await write.text()).toMatch(/OTP verification required/i);

    /* Sends a code to C's alias (the account's own inbox); the test never uses it. */
    expect((await signer.post(SIGN_API.otpSend(t))).status(), 'a code can be requested').toBeLessThan(300);
    const answers: number[] = [];
    for (let i = 0; i < 10 && !answers.includes(429); i++) {
      const wrong = String(100000 + Math.floor(Math.random() * 899999));
      answers.push((await signer.post(SIGN_API.otpVerify(t), { data: { code: wrong } })).status());
    }
    expect(answers, 'wrong codes are rejected, then verification locks (429)').toContain(429);
    expect(answers.indexOf(429) + 1, 'attempts allowed before the lock').toBeLessThanOrEqual(6);
    expect(answers.slice(0, answers.indexOf(429)).every((s) => s === 400), 'every wrong code before the lock is refused').toBe(true);
    expect((await signer.get(SIGN_API.pdf(t))).status(), 'still no PDF after failed attempts').toBe(403);
  });

  test('TOK-010 stored XSS: the title and signer name render as text on the signing page and in the library', async ({ browser, page }) => {
    const t = await token(A);
    const ctx = await browser.newContext({ storageState: { cookies: [], origins: [] } });
    const pages: [string, Page, string][] = [];
    try {
      const signerPage = await ctx.newPage();
      pages.push(['signing page', signerPage, `/sign/${t}`], ['documents library', page, `/documents?q=${encodeURIComponent('QA Security envelope')}`]);
      for (const [name, p, url] of pages) {
        const dialogs: string[] = [];
        p.on('dialog', (d) => { dialogs.push(d.message()); void d.dismiss(); });
        await p.goto(url);
        await p.waitForLoadState('networkidle', { timeout: 20_000 }).catch(() => undefined);
        /* A has already accepted the disclosure (TOK-003); reopening it shows the title and A's name again. */
        const disclosure = p.getByRole('button', { name: 'Disclosure', exact: true });
        if (p === signerPage && (await disclosure.isVisible().catch(() => false))) await disclosure.click();
        await expect(p.getByText('QA Security envelope').first(), `${name} shows the envelope`).toBeVisible({ timeout: 30_000 });
        expect(await p.evaluate(() => (window as unknown as { __xss?: number }).__xss), `${name}: payload executed`).toBeUndefined();
        expect(await p.locator('img[src="x"]').count(), `${name}: payload created an element`).toBe(0);
        expect(dialogs, `${name}: dialogs`).toEqual([]);
      }
    } finally {
      await ctx.close();
    }
  });

  test('TOK-008 a completed link cannot change the signed envelope', async ({ browser }) => {
    const t = await token(A);
    const a = envelope.recipients[A];
    expect((await signer.post(SIGN_API.consent(t))).status()).toBeLessThan(300);
    const session = (await (await signer.get(SIGN_API.session(t))).json()) as { fields: { id: string; type: string; required: boolean }[] };
    const signature = session.fields.find((f) => f.type === 'signature');
    expect(signature, 'A has a signature field').toBeTruthy();
    const sign = await signer.post(SIGN_API.signature(t, signature!.id), { data: { signature_type: 'typed', signature_text: 'QA Signer A' } });
    expect(sign.status(), `sign: ${(await sign.text()).slice(0, 120)}`).toBeLessThan(300);
    const complete = await signer.post(SIGN_API.complete(t));
    expect(complete.status(), `complete: ${(await complete.text()).slice(0, 120)}`).toBeLessThan(300);

    const checkbox = session.fields.find((f) => f.type === 'checkbox');
    const attempts: [string, Promise<{ status(): number }>][] = [
      ['change the signature', signer.post(SIGN_API.signature(t, signature!.id), { data: { signature_type: 'typed', signature_text: 'Changed' } })],
      ['change a field', signer.post(SIGN_API.value(t, checkbox?.id ?? a.fieldIds[0]), { data: { value: 'true' } })],
      ['complete again', signer.post(SIGN_API.complete(t))],
    ];
    for (const [what, request] of attempts) {
      const status = (await request).status();
      expect(status, `${what} after completion`).toBeGreaterThanOrEqual(400);
      expect(status, `${what} after completion must not be a 5xx`).toBeLessThan(500);
    }
    const recipients = (await (await sender.get(`${API.document(envelope.id)}/recipients`)).json()) as { id: string; status: string }[];
    expect(recipients.find((r) => r.id === a.id)?.status).toBe('completed');

    const ctx = await browser.newContext({ storageState: { cookies: [], origins: [] } });
    try {
      const page = await ctx.newPage();
      await page.goto(`/sign/${t}`);
      await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => undefined);
      await expect(page.getByRole('button', { name: /^(Finish|Start signing|Agree and review document)$/ }), 'no signing controls on a completed link').toHaveCount(0);
    } finally {
      await ctx.close();
    }
  });

  test('TOK-009 voiding the envelope revokes every outstanding link', async ({ browser }) => {
    const t = await token(B);
    expect((await signer.get(SIGN_API.session(t))).status(), 'B\'s link works before the void').toBe(200);
    const voided = await sender.post(`${API.document(envelope.id)}/void?reason=${encodeURIComponent('QA TOK-009 void')}`);
    expect(voided.status()).toBe(200);
    const after = await signer.get(SIGN_API.session(t));
    expect([403, 404, 410], `B's link after the void answered ${after.status()}`).toContain(after.status());
    expect(await after.text(), 'no envelope data after the void').not.toMatch(/"fields"\s*:\s*\[\s*\{/);
    expect((await signer.post(SIGN_API.value(t, envelope.recipients[B].requiredFieldId), { data: { value: 'after void' } })).status(), 'no writes after the void').toBeGreaterThanOrEqual(400);

    const ctx = await browser.newContext({ storageState: { cookies: [], origins: [] } });
    try {
      const page = await ctx.newPage();
      await page.goto(`/sign/${t}`);
      await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => undefined);
      await expect(page.getByRole('button', { name: /^(Finish|Start signing|Agree and review document)$/ }), 'no signing controls on a voided envelope').toHaveCount(0);
    } finally {
      await ctx.close();
    }
  });
});

/*
 * SEC-041 — a draft only ever holds a PDF. Each non-document upload is either refused or
 * converted; what the app serves back is always a script-free PDF download. One empty draft
 * is created for the test and permanently deleted afterwards.
 */
test.describe('Security · uploads @security @data', () => {
  test('SEC-041 HTML, SVG and disguised files are refused or served back only as a safe PDF', async ({ request }) => {
    const created = await request.post(API.documents, { data: { title: 'QA Security upload check' } });
    expect(created.status(), `create draft: ${(await created.text()).slice(0, 120)}`).toBeLessThan(300);
    const { id } = (await created.json()) as { id: string };
    try {
      const files = [
        { name: 'qa-xss.html', mimeType: 'text/html', buffer: Buffer.from(`<html><body><script>window.__xss=1</script>QA</body></html>`) },
        { name: 'qa-xss.svg', mimeType: 'image/svg+xml', buffer: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" onload="window.__xss=1"><script>window.__xss=1</script><rect width="10" height="10"/></svg>`) },
        { name: 'qa-disguised.pdf', mimeType: 'application/pdf', buffer: Buffer.from(`<html><script>window.__xss=1</script></html>`) },
        { name: 'qa-program.exe', mimeType: 'application/octet-stream', buffer: Buffer.from('MZ\x90\x00QA not a real program') },
      ];
      for (const file of files) {
        const upload = await request.post(`${API.document(id)}/upload-pdf`, { multipart: { upload: file }, timeout: 120_000 });
        expect(upload.status(), `${file.name} upload must not be a 5xx`).toBeLessThan(500);
        if (upload.status() >= 400) continue;
        /* Accepted: it must have been converted, and come back as an inert PDF download. */
        const pdf = await request.get(`${API.document(id)}/pdf`);
        const body = (await pdf.body()).toString('latin1');
        expect(pdf.headers()['content-type'], `${file.name} is served as a PDF`).toMatch(/^application\/pdf/);
        expect(body.startsWith('%PDF-'), `${file.name} was stored as a real PDF`).toBe(true);
        expect(body, `${file.name}: no script or HTML survives`).not.toMatch(/<script|onload=|onerror=|<html/i);
        expect(pdf.headers()['content-disposition'] ?? '', 'served as a download').toMatch(/^attachment/);
      }
    } finally {
      await deleteEnvelope(request, id);
    }
  });
});
