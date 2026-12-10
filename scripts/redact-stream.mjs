#!/usr/bin/env node
/**
 * Copies stdin to stdout with credentials redacted. CI pipes Playwright's output through it,
 * because GitHub Actions logs of a public repository are readable by anyone and Playwright
 * prints full request headers (including `cookie: sf_session=…`) when an API call times out.
 * The rules live in scripts/redact.cjs (shared with the dashboard report).
 *
 *   set -o pipefail; npx playwright test … 2>&1 | node scripts/redact-stream.mjs
 */
import readline from 'node:readline';
import redact from './redact.cjs';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  process.stdout.write(redact.redactText(line) + '\n');
});
