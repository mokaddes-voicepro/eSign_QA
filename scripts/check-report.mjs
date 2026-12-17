#!/usr/bin/env node
/**
 * Gate in front of the CI report upload. Both repositories are public, so a run artifact can be
 * downloaded by any signed-in GitHub user; this script refuses (exit 1) unless the report is clean.
 *
 * The dashboard is already redacted when it is written (scripts/redact.cjs) and CI records no
 * traces or videos (playwright.config.ts). This checks the result independently:
 *   1. only .html, .json and screenshot files: no traces (.zip), videos or page snapshots;
 *   2. none of the live session's values (cookies and storage tokens from the saved storage
 *      state, the account password and e-mail) appears in any file, raw or URL-encoded;
 *   3. no unredacted cookie / authorization header, app cookie, JWT or API key in the text files.
 * Only file names and the kind of finding are printed, never the value.
 *
 * Usage: node scripts/check-report.mjs [dir=dashboard-report]
 */
import fs from 'node:fs';
import path from 'node:path';

const dir = process.argv[2] ?? 'dashboard-report';
if (!fs.existsSync(dir)) {
  console.log(`No report at ${dir}: nothing to upload.`);
  process.exit(1);
}

const TEXT = new Set(['.html', '.json']);
const IMAGE = new Set(['.png', '.jpg', '.jpeg']);

/* 2. Values that must never be published. */
const secrets = [];
const statePath = process.env.AUTH_STATE_PATH || 'auth/storageState.json';
if (fs.existsSync(statePath)) {
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  for (const c of state.cookies ?? []) if (String(c.value ?? '').length >= 8) secrets.push([`cookie ${c.name}`, String(c.value)]);
  for (const o of state.origins ?? [])
    for (const item of o.localStorage ?? [])
      if (String(item.value ?? '').length >= 16) secrets.push([`storage ${item.name}`, String(item.value)]);
} else {
  console.log(`::warning title=Report check::No storage state at ${statePath}; checking patterns only.`);
}
for (const name of ['ESIGN_PASSWORD', 'ESIGN_EMAIL', 'GMAIL_APP_PASSWORD']) {
  const v = process.env[name];
  if (v && v.length >= 6) secrets.push([name, v]);
}
const needles = secrets.flatMap(([label, v]) => {
  const variants = new Set([v, encodeURIComponent(v), JSON.stringify(v).slice(1, -1)]);
  return [...variants].map((s) => [label, s]);
});

/* 3. Credential shapes that should have been redacted. */
const PATTERNS = [
  ['cookie/authorization header', /\b(?:set-)?cookie:[ \t]*(?!\[redacted\])\S|\bauthorization:[ \t]*(?!\[redacted\])\S/i],
  ['app cookie', /\b(?:sf_session|esp_device)=(?!\[redacted\])[^;\s"'\\]/],
  ['JWT', /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ['API key', /\b[sr]k_(?:live|test)_(?!\[redacted\])[A-Za-z0-9]{8,}/],
];

const findings = [];
const walk = (d) =>
  fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));

let files = 0;
for (const file of walk(dir)) {
  files++;
  const ext = path.extname(file).toLowerCase();
  if (!TEXT.has(ext) && !IMAGE.has(ext)) {
    findings.push(`${file}: file type ${ext || '(none)'} is not allowed in the published report`);
    continue;
  }
  const body = fs.readFileSync(file, TEXT.has(ext) ? 'utf8' : 'latin1');
  for (const [label, needle] of needles) if (body.includes(needle)) findings.push(`${file}: contains the live ${label}`);
  if (TEXT.has(ext)) for (const [label, re] of PATTERNS) if (re.test(body)) findings.push(`${file}: unredacted ${label}`);
}

if (findings.length) {
  console.log(`::error title=Report not uploaded::${findings.length} finding(s) in ${dir}; the report stays private to the runner.`);
  for (const f of [...new Set(findings)]) console.log(`  - ${f}`);
  process.exit(1);
}
console.log(`Report ${dir} is clean: ${files} files, checked against ${secrets.length} session values and ${PATTERNS.length} credential patterns.`);
