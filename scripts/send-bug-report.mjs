// Emails the CI bug report (xlsx + md) to the people in BUG_REPORT_RECIPIENTS.
//   node scripts/send-bug-report.mjs <report-dir>
// BUG_REPORT_RECIPIENTS: comma / semicolon / space separated list (repository variable).
// SMTP_HOST, SMTP_PORT, SMTP_SECURE, SMTP_USER, SMTP_PASS, SMTP_FROM come from repository secrets.
import fs from 'node:fs';
import path from 'node:path';
import nodemailer from 'nodemailer';

const dir = process.argv[2] || 'bug-report';
const env = process.env;
const recipients = (env.BUG_REPORT_RECIPIENTS || '').split(/[,;\s]+/).filter(Boolean);
const missing = ['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS'].filter((k) => !env[k]);
if (!recipients.length) throw new Error('BUG_REPORT_RECIPIENTS is empty: no one to send the bug report to.');
if (missing.length) throw new Error(`Missing SMTP settings: ${missing.join(', ')}`);

const bad = recipients.filter((r) => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(r));
if (bad.length) throw new Error(`Invalid recipient address(es): ${bad.join(', ')}`);

const port = Number(env.SMTP_PORT);
const transport = nodemailer.createTransport({
  host: env.SMTP_HOST,
  port,
  secure: env.SMTP_SECURE ? /^(1|true|yes)$/i.test(env.SMTP_SECURE) : port === 465,
  auth: { user: env.SMTP_USER, pass: env.SMTP_PASS },
});

const files = fs.readdirSync(dir).filter((f) => /\.(xlsx|md)$/.test(f));
if (!files.some((f) => f.endsWith('.xlsx'))) throw new Error(`No bug report found in ${dir}`);
const mdFile = files.find((f) => f.endsWith('.md'));
const md = mdFile ? fs.readFileSync(path.join(dir, mdFile), 'utf8') : '';

const repo = env.GITHUB_REPOSITORY || 'eSign_QA';
const sha = (env.GITHUB_SHA || '').slice(0, 7);
const runUrl = env.GITHUB_SERVER_URL && env.GITHUB_RUN_ID ? `${env.GITHUB_SERVER_URL}/${repo}/actions/runs/${env.GITHUB_RUN_ID}` : '';
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

await transport.sendMail({
  from: env.SMTP_FROM || env.SMTP_USER,
  to: recipients,
  subject: `eSignPro QA bug report — ${repo} ${sha}`.trim(),
  text: `${runUrl ? `CI run: ${runUrl}\n\n` : ''}${md}\n\nThe full report (Excel) is attached.`,
  html: `${runUrl ? `<p>CI run: <a href="${runUrl}">${runUrl}</a></p>` : ''}<pre style="font:13px/1.4 Consolas,monospace;white-space:pre-wrap">${esc(md)}</pre><p>The full report (Excel) is attached.</p>`,
  attachments: files.map((f) => ({ filename: f, path: path.join(dir, f) })),
});
console.log(`Bug report sent to ${recipients.length} recipient(s): ${recipients.join(', ')}`);
