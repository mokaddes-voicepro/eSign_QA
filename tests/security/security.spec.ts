import { request as playwrightRequest } from '@playwright/test';
import { test, expect } from '../../src/fixtures/test';
import { requireData, requireEnv } from '../../src/helpers/precondition';
import { API, FOREIGN_ID, READ_ENDPOINTS } from '../../src/helpers/api';
import { env } from '../../src/config/env';
import { KNOWN_BUGS, expectOpenBugsToFail, knownBug } from '../../src/helpers/bugs';
import { BUILDER_DRAFT } from '../../src/helpers/builderDraft';
import { SIGN_API, TOKEN_PAGES, decodedVariants, findSecrets, randomToken } from '../../src/helpers/security';

/*
 * Light, non-destructive security checks (OWASP ASVS L1 / Top 10 smoke) against the
 * live deployment. Reads, form validation and requests the server must refuse — nothing
 * is created, no brute force, no load. The only writes are no-ops: SEC-029 re-saves the
 * current appearance and SEC-039 (@data) re-saves the current profile name.
 * Case ids SEC-001…SEC-016, SEC-026…SEC-039 (docs/TEST_CASES.md §17).
 */
const XSS = `"><img src=x onerror="window.__xss=1">`;
const EVIL = 'https://evil.example.com';

test.describe('Security · transport & headers @security', () => {
  test('SEC-001 HTTP is redirected to HTTPS', async () => {
    const ctx = await playwrightRequest.newContext();
    const response = await ctx.get(env.baseUrl.replace(/^https:/, 'http:') + '/login', { maxRedirects: 0 });
    expect([301, 302, 307, 308]).toContain(response.status());
    expect(response.headers()['location']).toMatch(/^https:\/\//);
    await ctx.dispose();
  });

  for (const path of ['/', '/login', '/overview']) {
    test(`SEC-002 security headers are set on ${path} @smoke`, async ({ request }) => {
      const response = await request.get(path);
      const h = response.headers();
      const maxAge = Number(/max-age=(\d+)/.exec(h['strict-transport-security'] ?? '')?.[1] ?? 0);
      expect(maxAge, 'HSTS max-age ≥ 1 year').toBeGreaterThanOrEqual(31_536_000);
      expect(h['x-content-type-options']).toBe('nosniff');
      /* Clickjacking: either X-Frame-Options or CSP frame-ancestors. */
      expect(h['x-frame-options'] === 'DENY' || h['x-frame-options'] === 'SAMEORIGIN' || /frame-ancestors/.test(h['content-security-policy'] ?? '')).toBe(true);
      expect(h['content-security-policy'] ?? '', 'Content-Security-Policy').toMatch(/default-src 'self'/);
      expect(h['referrer-policy'] ?? '').toMatch(/strict-origin|no-referrer|same-origin/);
    });
  }

  test('SEC-003 BUG-22 responses do not disclose server software versions', knownBug(KNOWN_BUGS.BUG22), async ({ request }) => {
    expectOpenBugsToFail();
    const h = (await request.get('/login')).headers();
    expect(h['server'] ?? '', 'Server header reveals a version').not.toMatch(/\d+\.\d+/);
    expect(h['x-powered-by'], 'X-Powered-By header present').toBeUndefined();
  });

  test('SEC-004 session cookie is HttpOnly, Secure and SameSite', async ({ context, page }) => {
    await page.goto('/overview');
    const cookie = (await context.cookies()).find((c) => c.name === 'sf_session');
    expect(cookie, 'sf_session cookie').toBeDefined();
    expect(cookie!.httpOnly, 'HttpOnly (not readable by scripts)').toBe(true);
    expect(cookie!.secure, 'Secure (HTTPS only)').toBe(true);
    expect(['Lax', 'Strict']).toContain(cookie!.sameSite);
    expect(await page.evaluate(() => document.cookie), 'session id not exposed to JavaScript').not.toContain('sf_session');
  });
});

test.describe('Security · access control @security', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  for (const url of READ_ENDPOINTS) {
    test(`SEC-005 anonymous ${url} returns no data`, async ({ request }) => {
      const response = await request.get(url, { maxRedirects: 0 });
      expect([302, 303, 307, 401, 403]).toContain(response.status());
      if (response.status() >= 300 && response.status() < 400) {
        /* Relative or absolute, but always this site's own login page (no open redirect). */
        const origin = new URL(env.baseUrl).origin.replace(/[.]/g, '\\.');
        expect(response.headers()['location']).toMatch(new RegExp(`^(${origin})?/login\\?next=`));
      }
      expect(await response.text(), 'no JSON payload leaked').not.toMatch(/"(id|email|organization_id)"\s*:/);
    });
  }

  for (const route of ['/contacts', '/reports', '/support', '/account/billing', `/documents/${FOREIGN_ID}/prepare`]) {
    test(`SEC-006 guest deep link ${route} redirects to sign in`, async ({ page }) => {
      await page.goto(route);
      await expect(page).toHaveURL(/\/login\?next=/);
      await expect(page.getByRole('heading', { name: 'Sign in to eSignPro' })).toBeVisible();
    });
  }
});

test.describe('Security · object access (IDOR) @security', () => {
  test('SEC-007 another tenant’s / unknown document is not readable via API or UI', async ({ request, page }) => {
    const api = await request.get(API.document(FOREIGN_ID));
    expect([403, 404]).toContain(api.status());

    const docRequests: number[] = [];
    page.on('response', (r) => { if (r.url().includes(`/api/proxy/documents/${FOREIGN_ID}`)) docRequests.push(r.status()); });
    await page.goto(`/documents/${FOREIGN_ID}/prepare`);
    await expect(page.getByText(/isn.t available|isn.t here|not found/i).first()).toBeVisible();
    /* No document content is rendered: no recipients panel, no placed fields, no page canvas. */
    await expect(page.getByRole('button', { name: /^Add recipient$/ })).toHaveCount(0);
    await expect(page.getByText(/\d+ fields? · autosaved/)).toHaveCount(0);
    expect(docRequests.filter((s) => s === 200), 'the browser never received the document').toEqual([]);
  });

  test('SEC-008 API payloads never include credentials or secrets', async ({ request }) => {
    for (const url of [API.me, API.documents, API.contacts, API.billingUsage]) {
      const text = await (await request.get(url)).text();
      expect(text, url).not.toMatch(/"(password|password_hash|hashed_password|secret|api_key|otp|totp_secret|reset_token)"\s*:/i);
      expect(text, url).not.toMatch(/\$2[aby]\$\d{2}\$|\$argon2/);
    }
  });
});

test.describe('Security · injection & redirects @security', () => {
  test('SEC-009 reflected XSS: document search query is rendered as text', async ({ page }) => {
    const dialogs: string[] = [];
    page.on('dialog', (d) => { dialogs.push(d.message()); void d.dismiss(); });
    await page.goto(`/documents?q=${encodeURIComponent(XSS)}`);
    await page.waitForLoadState('networkidle').catch(() => undefined);
    expect(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBeUndefined();
    expect(await page.locator('img[src="x"]').count(), 'payload must not create an element').toBe(0);
    expect(dialogs).toEqual([]);
  });

  test('SEC-010 stored/reflected XSS: global search renders the payload as text', async ({ overviewPage, page }) => {
    await overviewPage.goto();
    const box = page.getByRole('combobox', { name: /search/i }).first();
    /* The shortcut is ignored until the shell has hydrated (TEST_PLAN R3): retry until the dialog opens. */
    await expect(async () => {
      if (!(await box.isVisible().catch(() => false))) await page.keyboard.press('Control+k');
      await expect(box).toBeVisible({ timeout: 3_000 });
    }).toPass({ timeout: 20_000 });
    await box.fill(XSS);
    await page.waitForTimeout(1_500);
    expect(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBeUndefined();
    expect(await page.locator('img[src="x"]').count()).toBe(0);
    await page.keyboard.press('Escape');
  });

  test('SEC-011 open redirect: next= cannot send a signed-in user off-site', async ({ page }) => {
    for (const next of ['https://evil.example.com/', '//evil.example.com', 'javascript:alert(1)']) {
      await page.goto(`/login?next=${encodeURIComponent(next)}`);
      await page.waitForLoadState('networkidle').catch(() => undefined);
      expect(new URL(page.url()).host, `next=${next}`).toBe(new URL(env.baseUrl).host);
    }
  });

  test('SEC-012 guest: next= is not reflected as an off-site link or script', async ({ browser }) => {
    const ctx = await browser.newContext({ storageState: { cookies: [], origins: [] } });
    const page = await ctx.newPage();
    await page.goto(`/login?next=${encodeURIComponent('https://evil.example.com/' + XSS)}`);
    await page.waitForLoadState('networkidle').catch(() => undefined);
    expect(await page.locator('a[href*="evil.example.com"], form[action*="evil.example.com"]').count()).toBe(0);
    expect(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBeUndefined();
    await ctx.close();
  });
});

test.describe('Security · authentication hygiene @security', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test('SEC-013 login does not reveal whether an account exists', async ({ loginPage, page }) => {
    requireEnv('ESIGN_EMAIL', 'compare messages for a real and an unknown account');
    const messageFor = async (email: string) => {
      await loginPage.goto();
      await loginPage.login(email, 'Definitely-Wrong-Password1!');
      const msg = page.getByText(/invalid|incorrect|wrong|check your|not found|no account/i).first();
      await expect(msg).toBeVisible({ timeout: 15_000 });
      return (await msg.innerText()).trim();
    };
    const known = await messageFor(process.env.ESIGN_EMAIL!);
    const unknown = await messageFor(`qa.nobody.${Date.now()}@example.com`);
    expect(unknown, 'same generic message for unknown e-mail and wrong password').toBe(known);
  });

  test('SEC-014 password inputs are masked and use correct autocomplete', async ({ loginPage, registerPage, page }) => {
    await loginPage.goto();
    const loginPassword = page.locator('input[type="password"]');
    await expect(loginPassword).toHaveCount(1);
    await expect(loginPassword).toHaveAttribute('autocomplete', /current-password/);

    await registerPage.goto();
    const newPassword = page.locator('input[type="password"]');
    await expect(newPassword).toHaveCount(1);
    await expect(newPassword).toHaveAttribute('autocomplete', /new-password/);
  });

  test('SEC-015 forgot-password gives the same answer for unknown accounts', async ({ page }) => {
    await page.goto('/login/forgot');
    await page.getByRole('textbox', { name: 'Work email' }).fill(`qa.nobody.${Date.now()}@example.com`);
    await page.getByRole('button', { name: 'Send reset link' }).click();
    /* Expected: a neutral "if an account exists…" confirmation, never "no such account".
       Reset requests are throttled per client IP (SEC-040); while throttled every address gets
       the same "Too many password reset requests" answer, which is just as neutral. */
    const throttled = page.getByText(/too many password reset requests/i);
    await expect(page.getByText(/if .*account|check your (inbox|email)|we.ve sent|link (is )?on its way|sent/i).first().or(throttled)).toBeVisible({ timeout: 15_000 });
    if (await throttled.isVisible()) test.info().annotations.push({ type: 'observed', description: 'reset requests were throttled for this IP (SEC-040); the throttle answer is the same for every address' });
    await expect(page.getByText(/no account|not found|doesn.t exist|unknown (user|email)/i)).toHaveCount(0);
  });

  test('SEC-016 SQL/command meta-characters in login are handled as data', async ({ loginPage, page }) => {
    const responses: number[] = [];
    page.on('response', (r) => { if (r.request().method() === 'POST') responses.push(r.status()); });
    await loginPage.goto();
    await loginPage.emailInput.fill(`qa'--@example.com`);
    await loginPage.passwordInput.fill(`' OR '1'='1'; --`);
    await loginPage.signInButton.click();
    await page.waitForTimeout(3_000);
    await expect(page).toHaveURL(/\/login/);
    expect(responses.filter((s) => s >= 500), 'no 5xx for meta-characters').toEqual([]);
  });
});

/* ───────────────────────── Added 8 Dec 2026: tokens, leakage, CORS/CSRF, exposure ───────────────────────── */

test.describe('Security · secret links (anonymous) @security', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test('SEC-026 guessed, truncated or altered secret links reveal nothing', async ({ page, request }) => {
    await test.step('signer API: unknown tokens are refused without data or errors', async () => {
      for (const token of [randomToken(), randomToken(43), randomToken(63), 'a', `' OR '1'='1`, '..%2F..%2Fme', '%00']) {
        const response = await request.get(SIGN_API.session(token.startsWith('..') || token === '%00' ? token : encodeURIComponent(token)), { maxRedirects: 0 });
        /* "../../me" is normalised to /me, a signed-in page: a redirect to sign-in is fine, data is not. */
        if (response.status() >= 300 && response.status() < 400) expect(response.headers()['location'], `GET /api/sign/${token.slice(0, 12)}… redirects only to sign-in`).toMatch(/\/login\?next=/);
        else expect(response.status(), `GET /api/sign/${token.slice(0, 12)}…`).toBeGreaterThanOrEqual(400);
        expect(response.status(), `GET /api/sign/${token.slice(0, 12)}… must not be a 5xx`).toBeLessThan(500);
        const body = await response.text();
        expect(body, 'no envelope data for an unknown token').not.toMatch(/"(document|recipient|fields|current_recipient_id)"\s*:/);
        expect(body, 'no stack trace or SQL').not.toMatch(/Traceback|psycopg|SQLSTATE|at \w+\.\w+ \(/);
      }
    });

    await test.step('signing page: "Link not recognised", not cacheable, not frameable', async () => {
      const response = await page.goto(`/sign/${randomToken()}`);
      await expect(page.getByText('This signing link is not valid')).toBeVisible();
      const h = response!.headers();
      expect(h['cache-control'] ?? '', 'signing pages are never cached').toMatch(/no-store/);
      expect(h['x-frame-options'] === 'DENY' || /frame-ancestors 'none'/.test(h['content-security-policy'] ?? ''), 'signing pages cannot be framed (clickjacking)').toBe(true);
      expect(h['referrer-policy'] ?? '', 'the token never leaves in a Referer').toMatch(/strict-origin|no-referrer|same-origin/);
    });

    await test.step('reset, invite, e-mail verification and embed links: no form, no data for a made-up token', async () => {
      for (const prefix of TOKEN_PAGES.filter((p) => p !== '/sign/')) {
        const response = await page.goto(prefix + randomToken(), { waitUntil: 'domcontentloaded' });
        await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => undefined);
        expect(response!.status(), `${prefix}<random> must not be a 5xx`).toBeLessThan(500);
        await expect(page.locator('input[type="password"]').and(page.locator('[autocomplete="new-password"]')), `${prefix}<random> must not offer to set a password`).toHaveCount(0);
        await expect(page.getByRole('heading', { name: /accept|join|welcome to|verified/i }), `${prefix}<random> must not accept the made-up token`).toHaveCount(0);
      }
    });

    await test.step('password reset API refuses a made-up token with a generic message', async () => {
      const response = await request.post('/api/auth/password/reset', { data: { token: randomToken(43), password: 'Unused-Password-123!' } });
      expect(response.status()).toBe(400);
      const body = await response.text();
      expect(body).toMatch(/invalid or has expired/i);
      expect(body).not.toMatch(/Traceback|SQLSTATE|user|account/i);
    });
  });
});

test.describe('Security · cross-origin access (CORS / CSRF) @security', () => {
  test('SEC-027 the API grants no other origin access (CORS)', async ({ request }) => {
    for (const url of [API.me, API.documents, '/api/auth/login', SIGN_API.session(randomToken())]) {
      const simple = await request.get(url, { headers: { Origin: EVIL }, maxRedirects: 0 });
      expect(simple.headers()['access-control-allow-origin'] ?? '', `${url}: ACAO for a foreign origin`).not.toMatch(/evil\.example\.com|^\*$/);
      const preflight = await request.fetch(url, {
        method: 'OPTIONS',
        headers: { Origin: EVIL, 'Access-Control-Request-Method': 'PUT', 'Access-Control-Request-Headers': 'content-type' },
      });
      expect(preflight.headers()['access-control-allow-origin'] ?? '', `${url}: preflight from a foreign origin`).not.toMatch(/evil\.example\.com|^\*$/);
      expect(preflight.headers()['access-control-allow-credentials'] === 'true' && !!preflight.headers()['access-control-allow-origin'], `${url}: credentials never shared cross-origin`).toBe(false);
    }
  });

  test('SEC-028 cross-site "simple" requests (form or text/plain bodies) cannot change data', async ({ request }) => {
    const before = await (await request.get('/api/proxy/me/appearance')).json();
    for (const contentType of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x']) {
      const response = await request.put('/api/proxy/me/appearance', {
        headers: { 'content-type': contentType, Origin: EVIL },
        data: JSON.stringify({ mode: before.mode === 'dark' ? 'light' : 'dark', palette: before.palette }),
      });
      expect(response.status(), `${contentType} body from a foreign site`).toBeGreaterThanOrEqual(400);
      expect(response.status(), `${contentType} body must not be a 5xx`).toBeLessThan(500);
    }
    expect(await (await request.get('/api/proxy/me/appearance')).json(), 'nothing was changed').toEqual(before);
  });

  test('SEC-029 BUG-48 writes carrying a foreign Origin are refused', knownBug(KNOWN_BUGS.BUG48), async ({ request }) => {
    expectOpenBugsToFail();
    /* A no-op: re-saves the current appearance, so nothing changes whatever the answer. */
    const current = await (await request.get('/api/proxy/me/appearance')).json();
    const response = await request.put('/api/proxy/me/appearance', {
      headers: { 'content-type': 'application/json', Origin: EVIL, 'Sec-Fetch-Site': 'cross-site' },
      data: { mode: current.mode, palette: current.palette },
    });
    expect(response.status(), 'a write from https://evil.example.com should be refused').toBe(403);
  });
});

test.describe('Security · caching and exposure @security', () => {
  test('SEC-030 signed-in pages, API answers and document downloads are never cached', async ({ request }) => {
    for (const url of [API.me, API.documents, API.contacts, API.billingUsage]) {
      expect((await request.get(url)).headers()['cache-control'] ?? '', url).toMatch(/no-store/);
    }
    for (const url of ['/overview', '/contacts', '/account/security']) {
      expect((await request.get(url)).headers()['cache-control'] ?? '', url).toMatch(/no-store|private/);
    }
    const docs = (await (await request.get(API.documents)).json()) as { id: string; title: string }[];
    const draft = docs.find((d) => d.title === BUILDER_DRAFT);
    requireData(draft, `the fixed builder draft "${BUILDER_DRAFT}" is missing (any builder spec re-creates it)`);
    const pdf = await request.get(`${API.document(draft.id)}/pdf`);
    const h = pdf.headers();
    expect(pdf.status()).toBe(200);
    expect(h['content-type']).toMatch(/^application\/pdf/);
    expect(h['content-disposition'] ?? '', 'served as a download, never rendered inline as a page').toMatch(/^attachment/);
    expect(h['x-content-type-options']).toBe('nosniff');
    expect(h['cache-control'] ?? '', 'the PDF is not kept by shared caches').toMatch(/no-store|private/);
  });

  test('SEC-031 shipped JavaScript has no source maps and no secret keys', async ({ page, request }) => {
    const scripts = new Set<string>();
    page.on('response', (r) => { if (/\/_next\/static\/.+\.js(\?|$)/.test(r.url())) scripts.add(r.url()); });
    for (const route of ['/overview', '/documents', '/account/security', '/account/integrations']) {
      await page.goto(route, { waitUntil: 'domcontentloaded' });
      await page.waitForLoadState('networkidle', { timeout: 20_000 }).catch(() => undefined);
    }
    expect(scripts.size, 'the app loaded its script chunks').toBeGreaterThan(10);
    const problems: string[] = [];
    for (const url of scripts) {
      const js = await (await request.get(url)).text();
      if (/[#@] sourceMappingURL=/.test(js)) problems.push(`${url}: sourceMappingURL comment`);
      for (const secret of findSecrets(js)) problems.push(`${url}: ${secret}`);
      const map = await request.get(`${url}.map`);
      if (map.ok() && /"mappings"\s*:/.test(await map.text())) problems.push(`${url}.map is served`);
    }
    expect(problems).toEqual([]);
  });

  test('SEC-032 BUG-49 the backend API description is not public', knownBug(KNOWN_BUGS.BUG49), async ({ playwright }) => {
    expectOpenBugsToFail();
    const anon = await playwright.request.newContext({ baseURL: env.baseUrl, timeout: 120_000 });
    try {
      const schema = await anon.get('/api/openapi.json', { maxRedirects: 0 });
      expect(schema.status() === 200 && /json/.test(schema.headers()['content-type'] ?? ''), 'anonymous GET /api/openapi.json returns the OpenAPI document').toBe(false);
      const docs = await anon.get('/api/docs', { maxRedirects: 0 });
      expect(docs.status() === 200 && /swagger/i.test(await docs.text()), 'anonymous GET /api/docs serves Swagger UI').toBe(false);
    } finally {
      await anon.dispose();
    }
  });

  test('SEC-033 source, config and VCS files are not served', async ({ playwright }) => {
    const anon = await playwright.request.newContext({ baseURL: env.baseUrl });
    try {
      const files: [string, RegExp][] = [
        ['/.env', /^[A-Z_]+=|DATABASE_URL|SECRET/m],
        ['/.git/config', /\[core\]|repositoryformatversion/],
        ['/.git/HEAD', /^ref: refs\//m],
        ['/package.json', /"dependencies"\s*:/],
        ['/next.config.js', /module\.exports|nextConfig/],
        ['/.DS_Store', /Bud1/],
        ['/server-status', /Apache Server Status|Total Accesses/],
        ['/nginx.conf', /server_name|proxy_pass/],
        ['/docker-compose.yml', /services:/],
        ['/_next/static/../../.env', /^[A-Z_]+=/m],
      ];
      for (const [path, content] of files) {
        const response = await anon.get(path, { maxRedirects: 0 });
        expect(response.status() === 200 && content.test(await response.text()), `${path} must not be served`).toBe(false);
      }
    } finally {
      await anon.dispose();
    }
  });

  test('SEC-034 a workspace admin cannot reach platform-admin, partner or impersonation APIs', async ({ request }) => {
    const me = await (await request.get(API.me)).json();
    expect(me.is_platform_admin, 'the test user is a workspace admin, not a platform admin').toBe(false);
    for (const url of [
      '/api/proxy/saas/overview', '/api/proxy/saas/tenants', '/api/proxy/saas/directory', '/api/proxy/saas/logs',
      '/api/proxy/saas/security-posture', '/api/proxy/saas/mail', '/api/proxy/saas/invoices', '/api/proxy/saas/revenue',
      '/api/proxy/platform/catalog-templates', '/api/proxy/support/queue', '/api/proxy/support/agents',
      '/api/proxy/partner-portal/customers', '/api/proxy/v1/partner/organizations',
    ]) {
      const response = await request.get(url, { maxRedirects: 0 });
      expect([401, 403, 404], `GET ${url}`).toContain(response.status());
      expect(await response.text(), `${url} returns no data`).not.toMatch(/"(items|tenants|organizations|customers)"\s*:\s*\[/);
    }
    const impersonate = await request.post('/api/proxy/auth/impersonate', { data: { user_id: FOREIGN_ID } });
    expect(impersonate.status(), 'impersonation is refused').toBeGreaterThanOrEqual(400);
    expect(impersonate.status()).toBeLessThan(500);
    expect((await (await request.get(API.me)).json()).id, 'still the same user afterwards').toBe(me.id);
  });
});

test.describe('Security · client-side leakage @security', () => {
  test('SEC-035 no session, token or e-mail leaks into URLs, third parties, browser storage or the console', async ({ page, context }) => {
    const session = (await context.cookies()).find((c) => c.name === 'sf_session')?.value;
    requireData(session, 'no sf_session cookie in the saved session (run npm run auth:refresh)');
    const email = ((await (await page.request.get(API.me)).json()) as { email: string }).email;
    const host = new URL(env.baseUrl).host;
    const leaks: string[] = [];
    const scan = (where: string, text: string, opts: { email: boolean }) => {
      const all = decodedVariants(text);
      if (all.includes(session)) leaks.push(`${where}: session cookie value`);
      if (opts.email && all.toLowerCase().includes(email.toLowerCase())) leaks.push(`${where}: account e-mail`);
      if (/[?&](password|passwd|token|access_token|session|api_key)=/i.test(all)) leaks.push(`${where}: credential in a query string`);
      for (const secret of findSecrets(all)) leaks.push(`${where}: ${secret}`);
    };
    page.on('request', (r) => {
      const thirdParty = new URL(r.url()).host !== host;
      /* First-party URLs may carry the e-mail only in a user-typed search; none of these pages does that. */
      scan(`${thirdParty ? 'third-party' : 'first-party'} ${r.method()} ${r.url().slice(0, 80)}`, r.url(), { email: true });
      if (thirdParty) scan(`third-party body/headers ${r.url().slice(0, 60)}`, `${r.postData() ?? ''}\n${r.headers()['referer'] ?? ''}`, { email: true });
    });
    page.on('console', (m) => scan(`console.${m.type()}`, m.text(), { email: true }));

    for (const route of ['/overview', '/documents', '/contacts', '/reports', '/account/profile', '/account/security', '/account/billing']) {
      await page.goto(route, { waitUntil: 'domcontentloaded' });
      await page.waitForLoadState('networkidle', { timeout: 20_000 }).catch(() => undefined);
      const storage = await page.evaluate(() => {
        const dump = (s: Storage) => Object.keys(s).map((k) => `${k}=${s.getItem(k)}`);
        return [...dump(localStorage), ...dump(sessionStorage)];
      });
      for (const entry of storage) {
        scan(`web storage on ${route} (${entry.slice(0, 30)})`, entry, { email: true });
        if (/^[^=]*(token|secret|password|session|jwt)[^=]*=/i.test(entry)) leaks.push(`web storage on ${route}: key "${entry.split('=')[0]}"`);
      }
    }
    expect([...new Set(leaks)]).toEqual([]);
  });

  test('SEC-036 session cookies are bounded in time and hidden from scripts', async ({ page, context }) => {
    await page.goto('/overview', { waitUntil: 'domcontentloaded' });
    const now = Date.now() / 1000;
    const own = (await context.cookies()).filter((c) => c.domain.replace(/^\./, '').endsWith(new URL(env.baseUrl).hostname));
    const limits: Record<string, number> = { sf_session: 30, esp_device: 90 };
    for (const [name, maxDays] of Object.entries(limits)) {
      const cookie = own.find((c) => c.name === name);
      expect(cookie, `${name} cookie`).toBeDefined();
      expect(cookie!.httpOnly && cookie!.secure, `${name} is HttpOnly and Secure`).toBe(true);
      expect(cookie!.expires, `${name} has an expiry`).toBeGreaterThan(now);
      expect((cookie!.expires - now) / 86_400, `${name} lifetime in days`).toBeLessThanOrEqual(maxDays + 0.1);
    }
    /* Every other first-party cookie readable by scripts must not look like a credential. */
    for (const c of own.filter((c) => !c.httpOnly && !c.name.startsWith('__stripe'))) {
      expect(c.name, `script-readable cookie ${c.name}`).not.toMatch(/sess|token|auth|jwt|device/i);
    }
  });

  test('SEC-037 the workspace activity log is tenant-scoped and holds no secrets', async ({ request }) => {
    const me = await (await request.get(API.me)).json();
    /* The log endpoint is slow (10 000+ entries); give it a minute. */
    const response = await request.get('/api/proxy/logs?limit=200', { timeout: 60_000 });
    expect(response.status()).toBe(200);
    const body = await response.text();
    const items = (JSON.parse(body).items ?? []) as { organization_id: string | null }[];
    expect(items.length, 'the log has entries').toBeGreaterThan(0);
    expect(items.filter((i) => i.organization_id && i.organization_id !== me.organization_id).length, 'entries from other organizations').toBe(0);
    expect(body, 'no signing-link token in the log').not.toMatch(/\/sign\/[A-Za-z0-9_-]{32,}/);
    expect(body, 'no reset/verify/invite token in the log').not.toMatch(/\/(reset-password|verify-email|accept-invite|embed)\/[A-Za-z0-9_-]{20,}/);
    expect(body, 'no credentials in the log').not.toMatch(/"(password|current_password|code|otp|refresh_token|access_token)"\s*:\s*"[^"]+"|sf_session=|Bearer [A-Za-z0-9._-]{20,}/i);
    expect(findSecrets(body)).toEqual([]);
  });

  test('SEC-038 API keys are only ever listed masked', async ({ request }) => {
    const response = await request.get('/api/proxy/api-keys');
    expect([200, 402, 403], 'API keys list (402/403 when the plan has no API access)').toContain(response.status());
    const body = await response.text();
    expect(findSecrets(body), 'no full API key in the list').toEqual([]);
    if (response.status() === 200) {
      for (const key of JSON.parse(body) as Record<string, unknown>[]) {
        expect(String(key.masked ?? ''), 'shown masked').toMatch(/•{6,}|\*{6,}/);
        expect(Object.keys(key).filter((k) => /^(secret|key|token|api_key|full_key|plaintext)$/i.test(k)), 'no secret-bearing field').toEqual([]);
      }
    }
  });
});

test.describe('Security · privilege fields @security @data', () => {
  test('SEC-039 role, platform-admin and partner flags cannot be set through the profile API (mass assignment)', async ({ request }) => {
    const before = await (await request.get(API.me)).json();
    /* Only fields that would be harmless if a regression ever accepted them; the name is re-saved unchanged. */
    const response = await request.patch(API.me, { data: { name: before.name, role: 'owner', is_platform_admin: true, is_partner: true, managed_by: FOREIGN_ID } });
    expect(response.status(), 'the profile update itself is accepted or rejected cleanly').toBeLessThan(500);
    const after = await (await request.get(API.me)).json();
    for (const field of ['name', 'role', 'is_platform_admin', 'is_partner', 'managed_by', 'organization_id', 'email']) {
      expect(after[field], `${field} is unchanged`).toEqual(before[field]);
    }
  });
});
