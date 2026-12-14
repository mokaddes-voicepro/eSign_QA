import { request, type FullConfig } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Global setup: stop the run when the saved session is signed out.
 *
 * Without it a dead session makes every authenticated spec fail on /login (about 200
 * failures on 13 Dec 2026) and those failures then read as product bugs, including the
 * known-bug reproductions. Enforced on CI (or with REQUIRE_SESSION=1); locally it only
 * warns, so guest-only specs still run. SKIP_SESSION_CHECK=1 turns it off.
 */
export default async function globalSetup(config: FullConfig): Promise<void> {
  if (process.env.SKIP_SESSION_CHECK) return;
  const enforce = !!process.env.CI || !!process.env.REQUIRE_SESSION;
  const statePath = path.resolve(process.env.AUTH_STATE_PATH || 'auth/storageState.json');
  const baseURL = config.projects[0]?.use.baseURL || process.env.BASE_URL || 'https://esignpro.net';

  const fail = (why: string) => {
    const msg = `Session invalid: ${why} Run "npm run auth:refresh" (or "npm run auth:save" if the device is no longer trusted).`;
    if (enforce) throw new Error(msg);
    console.warn(`\n⚠ ${msg} Authenticated specs will fail.\n`);
  };

  if (!fs.existsSync(statePath)) return fail(`no session file at ${statePath}.`);

  const ctx = await request.newContext({ baseURL, storageState: statePath });
  try {
    const res = await ctx.get('/api/proxy/me', { maxRedirects: 0, timeout: 30_000 });
    const type = res.headers()['content-type'] ?? '';
    if (res.status() !== 200 || !type.includes('application/json')) {
      return fail(`/api/proxy/me answered ${res.status()} (${type || 'no content type'}), i.e. signed out.`);
    }
  } catch (e) {
    /* Site unreachable is an environment problem the specs report themselves. */
    console.warn(`Session check skipped: ${(e as Error).message}`);
  } finally {
    await ctx.dispose();
  }
}
