/**
 * Credential redaction shared by everything CI publishes from a public repository:
 *   - scripts/redact-stream.mjs  — the Actions log (Playwright's console output)
 *   - reporters/dashboard-reporter.ts — every string written into the dashboard report
 *
 * Playwright prints full request headers (including `cookie: sf_session=…`) when an API call
 * times out, and error messages can quote URLs with signing/reset tokens.
 * scripts/check-report.mjs then verifies the report before it is uploaded.
 *
 * CommonJS so both the ESM scripts and the TypeScript reporter can load it without a build step.
 */
'use strict';

const RULES = [
  /* Cookie and Authorization headers in Playwright call logs (to the end of that line). */
  [/\b((?:set-)?cookie|authorization|x-api-key|x-embed-token):[ \t].*$/gim, '$1: [redacted]'],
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

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/* The account's own credentials, when the run has them (CI secrets / local .env). */
const LITERALS = [
  ['ESIGN_PASSWORD', '[redacted-password]'],
  ['ESIGN_EMAIL', '[redacted-email]'],
  ['GMAIL_APP_PASSWORD', '[redacted-password]'],
]
  .map(([name, to]) => [process.env[name], to])
  .filter(([value]) => typeof value === 'string' && value.length >= 6)
  .map(([value, to]) => [new RegExp(escapeRe(value), 'gi'), to]);

/** Redacts credentials from one string (single or multi-line). */
function redactText(text) {
  let out = text;
  for (const [re, to] of RULES) out = out.replace(re, to);
  for (const [re, to] of LITERALS) out = out.replace(re, to);
  return out;
}

/** Deep copy of a JSON-like value with every string passed through redactText. */
function redactDeep(value) {
  if (typeof value === 'string') return redactText(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactDeep(v);
    return out;
  }
  return value;
}

module.exports = { redactText, redactDeep };
