import fs from 'node:fs';
import { request as playwrightRequest, type BrowserContext, type Page } from '@playwright/test';
import { test, expect } from '../../src/fixtures/test';
import { requireData, requireEnv } from '../../src/helpers/precondition';
import { API } from '../../src/helpers/api';
import { env } from '../../src/config/env';
import { LoginPage } from '../../src/pages/LoginPage';
import { KNOWN_BUGS, expectOpenBugsToFail, knownBug } from '../../src/helpers/bugs';

/*
 * Session management. SESS-001/002 work on a copy of the saved cookies and never
 * touch the real session. SESS-003 signs out, which ends the account's single
 * active session: it runs in the serial `chromium-account` project after every other
 * Chromium test, and the session-restore teardown signs back in afterwards.
 * SESS-005/007 (cross-site logout) and SESS-006 (tampered cookie) keep the session alive; SESS-004
 * signs in again last and saves that session. Case ids: SESS-001…SESS-007 (NF-008, AUTH-019).
 */
test.describe('Security · session management @security', () => {
  test('SESS-001 losing the session cookie sends the user to sign in with next= (NF-008)', async ({ page, context }) => {
    await page.goto('/contacts');
    await expect(page.getByRole('heading', { level: 1, name: 'Contacts' })).toBeVisible();

    await context.clearCookies();
    await page.goto('/reports');
    await expect(page).toHaveURL(/\/login\?next=%2Freports/);
  });

  test('SESS-002 a forged session cookie is rejected', async ({ browser }) => {
    const ctx = await browser.newContext({ storageState: { cookies: [], origins: [] } });
    await ctx.addCookies([{ name: 'sf_session', value: 'forged-' + 'a'.repeat(40), domain: new URL(env.baseUrl).hostname, path: '/', secure: true, httpOnly: true, sameSite: 'Lax' }]);
    const page = await ctx.newPage();
    await page.goto('/overview');
    await expect(page).toHaveURL(/\/login/);
    const api = await ctx.request.get(API.me, { maxRedirects: 0 });
    expect(api.status()).not.toBe(200);
    await ctx.close();
  });

  test('SESS-006 a tampered session cookie cannot raise privileges or switch identity', async ({ browser, request }) => {
    const saved = JSON.parse(fs.readFileSync(env.authStatePath, 'utf8')) as { cookies: { name: string; value: string; domain: string; path: string }[] };
    const real = saved.cookies.find((c) => c.name === 'sf_session');
    requireData(real, 'no sf_session cookie in the saved session (run npm run auth:refresh)');
    /* The cookie is base64url JSON: { t: access JWT, u: user claims, r: refresh token, rm }. */
    let decoded: { t: string; u: Record<string, unknown>; r?: string };
    try {
      decoded = JSON.parse(Buffer.from(real.value, 'base64url').toString('utf8'));
    } catch {
      throw new Error('Precondition failed (format): sf_session is no longer base64url JSON — update SESS-006 to the new format');
    }
    const meBefore = await (await request.get(API.me)).json();
    expect(meBefore.is_platform_admin, 'the test user is not a platform admin').toBe(false);
    const [header, payload] = decoded.t.split('.');
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
    /* No refresh token in any forgery, so no variant can rotate (and so revoke) the real session. */
    const variants: [string, object][] = [
      ['user claims raised (platform admin, owner, other e-mail and organization)', { ...decoded, r: '', u: { ...decoded.u, role: 'owner', is_platform_admin: true, email: 'qa.someone.else@example.com', organization_id: '00000000-0000-4000-8000-000000000000' } }],
      ['access token with alg "none"', { ...decoded, r: '', t: `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ ...claims, is_platform_admin: true })}.` }],
      ['access token claims edited, signature kept', { ...decoded, r: '', t: `${header}.${b64({ ...claims, sub: '00000000-0000-4000-8000-000000000000' })}.${decoded.t.split('.')[2]}` }],
    ];
    for (const [what, forged] of variants) {
      const ctx = await browser.newContext({ storageState: { cookies: [], origins: [] } });
      try {
        await ctx.addCookies([{ name: 'sf_session', value: Buffer.from(JSON.stringify(forged)).toString('base64url'), domain: new URL(env.baseUrl).hostname, path: '/', secure: true, httpOnly: true, sameSite: 'Lax' }]);
        const me = await ctx.request.get(API.me, { maxRedirects: 0 });
        if (me.status() === 200) {
          const body = await me.json();
          expect({ id: body.id, email: body.email, org: body.organization_id, admin: body.is_platform_admin, role: body.role }, `${what}: /me must come from the server, not the cookie`).toEqual({ id: meBefore.id, email: meBefore.email, org: meBefore.organization_id, admin: false, role: meBefore.role });
        }
        expect([401, 403, 404, 307], `${what}: platform-admin API`).toContain((await ctx.request.get('/api/proxy/saas/overview', { maxRedirects: 0 })).status());
        if (/alg|edited/.test(what)) expect(me.status(), `${what}: a forged access token must not authenticate`).not.toBe(200);
      } finally {
        await ctx.close();
      }
    }
  });

  test('SESS-005 a link on another site cannot sign the user out (logout CSRF, GET)', async ({ page, context }) => {
    await crossSiteLogout(page, context, 'get');
    expect((await context.cookies()).some((c) => c.name === 'sf_session'), 'the browser still holds its session cookie').toBe(true);
    expect((await context.request.get(API.me, { maxRedirects: 0 })).status(), 'the session still works').toBe(200);
  });

  test('SESS-007 BUG-51 a form on another site cannot sign the user out (logout CSRF, POST)', knownBug(KNOWN_BUGS.BUG51), async ({ page, context, request }) => {
    expectOpenBugsToFail();
    await crossSiteLogout(page, context, 'post');
    /* Evidence: is the server-side session still alive (only the browser's cookie cleared)? */
    const serverSide = (await request.get(API.me, { maxRedirects: 0 })).status() === 200;
    test.info().annotations.push({ type: 'observed', description: `server-side session ${serverSide ? 'still valid — only the browser cookie was cleared' : 'revoked'}` });
    expect((await context.cookies()).some((c) => c.name === 'sf_session'), 'the browser still holds its session cookie after a cross-site POST').toBe(true);
    expect((await context.request.get(API.me, { maxRedirects: 0 })).status(), 'the browser session still works').toBe(200);
  });

  test('SESS-003 sign out ends the session server-side (AUTH-019) @signout', async ({ page, context, navigation }) => {
    requireData(fs.existsSync(env.authStatePath), 'no saved session file (run npm run auth:save)');

    await page.goto('/overview');
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    const before = (await context.cookies()).find((c) => c.name === 'sf_session');
    expect(before).toBeDefined();

    await navigation.signOutFromMenu();
    await expect(page).toHaveURL(/\/(login|$)|\/\?|esignpro\.net\/?$/, { timeout: 15_000 });

    /* Back button must not show the signed-in app again. */
    await page.goBack().catch(() => undefined);
    /* The app notices the revoked session and redirects to /login on its own; a reload
       during that redirect is aborted, so only reload if it stays on the app page. */
    try {
      await expect(page).toHaveURL(/\/login/, { timeout: 10_000 });
    } catch {
      await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => undefined);
      await expect(page).toHaveURL(/\/login/, { timeout: 15_000 });
    }

    /* Replaying the old cookie must not work: the session was revoked on the server. */
    const replay = await playwrightRequest.newContext({ baseURL: env.baseUrl, extraHTTPHeaders: { cookie: `sf_session=${before!.value}` } });
    const response = await replay.get(API.me, { maxRedirects: 0 });
    expect(response.status(), 'old session cookie still accepted after sign-out').not.toBe(200);
    await replay.dispose();
  });

  /* Signs in (ending any other session) and saves the new session back, so it also restores
     the session SESS-003 ended. Needs the trusted-device cookie, like SEC-022 / UF-05. */
  test('SESS-004 sign-in issues a fresh session id and hands no tokens to the page (session fixation)', async ({ browser, baseURL }) => {
    requireEnv('ESIGN_EMAIL', 'sign in');
    requireEnv('ESIGN_PASSWORD', 'sign in');
    requireData(fs.existsSync(env.authStatePath), 'no saved session file (run npm run auth:save)');
    const saved = JSON.parse(fs.readFileSync(env.authStatePath, 'utf8')) as { cookies: { name: string }[] };
    const host = new URL(env.baseUrl).hostname;
    const planted = `qa-fixation-${Date.now()}-${'x'.repeat(24)}`;
    const ctx = await browser.newContext({ baseURL, storageState: { cookies: saved.cookies.filter((c) => c.name !== 'sf_session') as never, origins: [] } });
    try {
      /* An attacker-chosen session id planted before sign-in. */
      await ctx.addCookies([{ name: 'sf_session', value: planted, domain: host, path: '/', secure: true, httpOnly: true, sameSite: 'Lax' }]);
      const page = await ctx.newPage();
      await page.goto('/login', { waitUntil: 'domcontentloaded' });
      const login = new LoginPage(page);
      await login.waitForReady();
      const answer = page.waitForResponse((r) => r.url().endsWith('/api/auth/login') && r.request().method() === 'POST');
      await login.login(env.user.email, env.user.password);
      const body = await (await answer).text();
      await page.waitForURL((u) => !/\/login$/.test(u.pathname), { timeout: 30_000 });
      requireData(!/\/login\/verify/.test(page.url()), 'the login asked for an e-mailed OTP: the trusted-device cookie has expired (run npm run auth:save)');

      expect(body, 'the sign-in answer carries no access/refresh/device token').not.toMatch(/"(access_token|refresh_token|device_token|token)"\s*:\s*"[^"]{8,}"/);
      expect(body, 'no JWT in the sign-in answer').not.toMatch(/eyJ[A-Za-z0-9_-]{10,}\.eyJ/);
      const issued = (await ctx.cookies()).find((c) => c.name === 'sf_session');
      expect(issued?.value, 'a session cookie is issued').toBeTruthy();
      expect(issued!.value, 'the planted session id is replaced at sign-in').not.toBe(planted);
      expect(issued!.httpOnly && issued!.secure, 'HttpOnly + Secure').toBe(true);
      expect(await page.evaluate(() => document.cookie), 'the session is not readable by scripts').not.toContain('sf_session');

      const attacker = await playwrightRequest.newContext({ baseURL: env.baseUrl, extraHTTPHeaders: { cookie: `sf_session=${planted}` } });
      expect((await attacker.get(API.me, { maxRedirects: 0 })).status(), 'the planted id grants nothing').not.toBe(200);
      await attacker.dispose();

      await ctx.storageState({ path: env.authStatePath });
    } finally {
      await ctx.close();
    }
  });
});

/**
 * Opens a page on another site (https://evil.example.com, served by the test) that sends the
 * signed-in browser to the logout endpoint: an auto-submitted POST form, or a followed GET link.
 */
async function crossSiteLogout(page: Page, context: BrowserContext, method: 'get' | 'post'): Promise<void> {
  await page.goto('/overview');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  const logout = `${env.baseUrl}/api/auth/logout`;
  await context.route('https://evil.example.com/**', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body:
        method === 'post'
          ? `<html><body><form id="f" method="POST" action="${logout}"></form><script>document.getElementById('f').submit()</script></body></html>`
          : `<html><body><a id="go" href="${logout}">continue</a><script>document.getElementById('go').click()</script></body></html>`,
    }),
  );
  try {
    await page.goto(`https://evil.example.com/${method}`);
    await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => undefined);
  } finally {
    await context.unroute('https://evil.example.com/**');
  }
}
