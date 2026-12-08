import { test, expect } from '../../src/fixtures/test';

/*
 * Brute-force protection — SEC-021, SEC-040 (docs/TEST_CASES.md §17). Recipient-OTP
 * lockout is TOK-007 (envelope-security.spec.ts).
 *
 * Only made-up @example.com addresses are used, so the real test account is never locked.
 * Observed limits (8 Dec 2026): sign-in 10 failures per account, then 429; password reset
 * 5 requests, then 429 — counted per client IP, so for a while afterwards SEC-015 sees the
 * throttle answer (it accepts it: the answer is the same for every address).
 * Runs last, in the serial `chromium-account` project.
 */
test.describe('Security · throttling @security', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test('SEC-021 repeated failed sign-ins are throttled, with a message that reveals nothing', async ({ request }) => {
    const email = `qa.nobody.throttle.${Date.now()}@example.com`;
    const statuses: number[] = [];
    let throttled = '';
    for (let attempt = 1; attempt <= 15; attempt++) {
      const response = await request.post('/api/auth/login', { data: { email, password: 'Wrong-Password-1!', remember: false } });
      statuses.push(response.status());
      const body = await response.text();
      if (response.status() === 429) {
        throttled = body;
        break;
      }
      expect(response.status(), `attempt ${attempt}`).toBe(401);
      expect(body, 'the same generic answer as for a wrong password (no account enumeration)').toMatch(/invalid email or password/i);
    }
    expect(statuses, 'sign-in attempts are throttled (429)').toContain(429);
    expect(statuses.indexOf(429) + 1, 'attempts allowed before the throttle').toBeLessThanOrEqual(11);
    expect(throttled, 'the throttle message reveals nothing about the account').not.toMatch(/not found|no account|doesn.t exist|unknown/i);
    /* Still throttled on the next attempt, even with a different password. */
    const again = await request.post('/api/auth/login', { data: { email, password: 'Another-Wrong-1!', remember: false } });
    expect(again.status()).toBe(429);
  });

  test('SEC-040 password-reset requests are throttled, and every answer is neutral', async ({ request }) => {
    const email = `qa.nobody.reset.${Date.now()}@example.com`;
    const statuses: number[] = [];
    for (let attempt = 1; attempt <= 8 && !statuses.includes(429); attempt++) {
      const response = await request.post('/api/auth/password/forgot', { data: { email } });
      statuses.push(response.status());
      const body = await response.text();
      if (response.status() === 429) expect(body).toMatch(/too many/i);
      else {
        expect(response.status(), `request ${attempt}`).toBe(200);
        expect(body, 'no hint that the address is unknown').not.toMatch(/not found|no account|unknown|doesn.t exist/i);
      }
    }
    expect(statuses, 'reset requests are throttled (429)').toContain(429);
    expect(statuses.indexOf(429) + 1, 'requests allowed before the throttle').toBeLessThanOrEqual(6);
  });
});
