#!/usr/bin/env node
/**
 * Copies stdin to stdout with credentials redacted. CI pipes Playwright's output through it,
 * because GitHub Actions logs of a public repository are readable by anyone and Playwright
 * prints full request headers (including `cookie: sf_session=…`) when an API call times out.
 *
 *   set -o pipefail; npx playwright test … 2>&1 | node scripts/redact-stream.mjs
 */
import readline from 'node:readline';

const RULES = [
  /* Cookie and Authorization headers in Playwright call logs. */
  [/\b((?:set-)?cookie|authorization|x-api-key|x-embed-token):\s.*$/gi, '$1: [redacted]'],
  /* App cookies anywhere else. */
  [/\b(sf_session|esp_device|__stripe_mid|__stripe_sid)=[^;\s"']+/g, '$1=[redacted]'],
  /* Secret links: signing, reset, verification, invitation and embed tokens. */
  [/\/(sign|reset-password|verify-email|accept-invite|embed|invite|share)\/[A-Za-z0-9._~%-]{16,}/g, '/$1/[redacted]'],
  [/([?&](?:token|code|key|access_token|session|session_id)=)[^&\s"']+/gi, '$1[redacted]'],
  /* JWTs and token fields in JSON bodies. */
  [/\beyJ[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]+){0,2}/g, '[redacted-jwt]'],
  [/("(?:access_token|refresh_token|device_token|mfa_token|signing_link|password)"\s*:\s*")[^"]*"/g, '$1[redacted]"'],
  /* API keys. */
  [/\b([sr]k_(?:live|test)_)[A-Za-z0-9]{8,}/g, '$1[redacted]'],
];

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  let out = line;
  for (const [re, to] of RULES) out = out.replace(re, to);
  process.stdout.write(out + '\n');
});
