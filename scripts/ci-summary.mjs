#!/usr/bin/env node
/**
 * Markdown job summary for CI, printed to stdout (the workflow appends it to $GITHUB_STEP_SUMMARY).
 *
 * CI uploads no artifacts: traces, videos, screenshots and the HTML report carry the signed-in
 * workspace and the session cookie, and both repositories are public. This summary is what a
 * run leaves behind instead: totals from the dashboard and the title + file of every test that
 * failed, read from test-results/junit.xml. Failure messages are NOT printed (they can quote page
 * text, URLs or tokens); reproduce a failure locally with the printed title.
 *
 * Usage: node scripts/ci-summary.mjs "<heading>"
 */
import fs from 'node:fs';

const heading = process.argv[2] ?? 'Playwright';
const out = [`## ${heading}`, ''];

const lastRun = 'dashboard-report/last-run.json';
if (fs.existsSync(lastRun)) {
  /* "Passed" excludes open known-bug checks that failed as expected (KNOWN_BUGS=expect-fail);
     they are counted under "Expected failures". Pass rate = tests that met their expectation. */
  const r = JSON.parse(fs.readFileSync(lastRun, 'utf8'));
  const t = r.totals;
  const xf = t.expectedFailures || 0;
  out.push('| Total | Passed | Expected failures (open bugs) | Failed | Flaky | Skipped | Pass rate |');
  out.push('|---:|---:|---:|---:|---:|---:|---:|');
  out.push(`| ${[t.total, t.passed - xf, xf, t.failed, t.flaky, t.skipped, (r.passRate * 100).toFixed(1) + '%'].join(' | ')} |`);
  out.push('');
}

const junit = 'test-results/junit.xml';
if (fs.existsSync(junit)) {
  const xml = fs.readFileSync(junit, 'utf8');
  const unescape = (s) => s.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  const failed = [];
  for (const m of xml.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
    if (!/<(failure|error)\b/.test(m[2] ?? '')) continue;
    const attr = (name) => unescape(new RegExp(`\\b${name}="([^"]*)"`).exec(m[1])?.[1] ?? '');
    failed.push(`- ${attr('name').replace(/\|/g, '\\|')} — \`${attr('classname')}\``);
  }
  out.push(failed.length ? `### Failed tests (${failed.length})` : '### No failed tests');
  out.push(...failed.slice(0, 100));
  if (failed.length > 100) out.push(`- … and ${failed.length - 100} more`);
  out.push('');
}

out.push('_No artifacts are uploaded (public repository; traces carry the session cookie). Re-run a failed test locally to get its trace._');
console.log(out.join('\n'));
