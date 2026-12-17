"""
Bug report for developers, built from the area reports of ONE CI run.

  python -I scripts/ci-bug-report.py <reports-dir> <out-dir> [--areas a,b,c]

<reports-dir> holds one folder per area (report-<area>/index.html, the redacted dashboard that
reporters/dashboard-reporter.ts writes). Bug descriptions, steps and severity come from the bug
register in qa-reports/triage.py; the STATUS of every bug comes from this run's result of its
reproduction test, never from an older run:

  Open         reproduction test fails   (defect still present)
  Regression   fails again after the bug was recorded as fixed (src/helpers/bugs.ts `fixed`)
  Fixed        reproduction test was expected to fail and passed (not yet recorded: update bugs.ts)
  Verified fixed  passes and already recorded as fixed
  Not run      no conclusive result in this run; the report says why (@data write test, account
               journey, no automated test, the area produced no report, or the test passed where
               the bug is not expected to show, see INCONCLUSIVE)

Bugs found fixed come first in the report, in their own section and sheet ("Fixed bugs").
Failures that are not bug reproductions are listed separately ("Other failures").
Writes QA_Bug_Report_CI.xlsx and QA_Bug_Report_CI.md.
"""
import json
import os
import re
import sys
from collections import Counter
from pathlib import Path

from openpyxl import Workbook
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "qa-reports"))
import triage  # noqa: E402

args = [a for a in sys.argv[1:] if not a.startswith("--")]
areas_expected = []
if "--areas" in sys.argv:
    areas_expected = [a for a in sys.argv[sys.argv.index("--areas") + 1].split(",") if a]
    args = [a for a in args if a != sys.argv[sys.argv.index("--areas") + 1]]
if len(args) != 2:
    raise SystemExit(__doc__)
reports, out = Path(args[0]), Path(args[1])
out.mkdir(parents=True, exist_ok=True)

SEV = {"S1": "Critical", "S2": "Major", "S3": "Moderate", "S4": "Minor"}
SEV_ORDER = ["Blocker", "Critical", "Major", "Moderate", "Minor", ""]
STATUS_ORDER = ["Regression", "Open", "Fixed", "Not run", "Verified fixed", "Closed"]
SESSION_ERR = re.compile(r"/login|Session invalid|Sign in to eSignPro|Precondition failed")


def load(folder: Path):
    html = (folder / "index.html").read_text(encoding="utf-8")
    m = re.search(r"window\.__DASHBOARD__ = (\{.*?\});\s*\n", html, re.S)
    if not m:
        raise SystemExit(f"no dashboard payload in {folder}")
    return json.loads(m.group(1))


def first_line(err):
    if not err:
        return ""
    msg = err.get("message") if isinstance(err, dict) else str(err)
    msg = re.sub(r"\x1b\[[0-9;]*m", "", msg or "")
    return re.sub(r"\s+", " ", msg).strip()[:300]


# ---------------------------------------------------------------- read the run
tests, areas_found, meta = [], [], {}
for d in sorted(p for p in reports.iterdir() if p.is_dir() and (p / "index.html").exists()):
    area = d.name.removeprefix("report-")
    data = load(d)
    areas_found.append(area)
    meta = meta or {k: data.get(k) for k in ("commit", "branch", "runDate", "baseUrl")}
    for t in data["tests"]:
        if t["project"] == "session-restore":
            continue
        tests.append({**t, "area": area})
if not tests:
    raise SystemExit("No area report found: nothing to build a bug report from.")
missing = [a for a in areas_expected if a not in areas_found]

run_url = ""
if os.environ.get("GITHUB_SERVER_URL") and os.environ.get("GITHUB_RUN_ID"):
    run_url = f"{os.environ['GITHUB_SERVER_URL']}/{os.environ['GITHUB_REPOSITORY']}/actions/runs/{os.environ['GITHUB_RUN_ID']}"
commit = (os.environ.get("GITHUB_SHA") or meta.get("commit") or "")[:7]

# ------------------------------------------------------------------- bug status
register = {b["id"]: b for b in triage.BUGS}
by_bug = {}
for t in tests:
    if t.get("bug"):
        by_bug.setdefault(t["bug"]["id"], []).append(t)


def status_of(bug_id):
    ts = by_bug.get(bug_id, [])
    states = {t["bug"]["state"] for t in ts}
    fixed = any(t["bug"].get("fixed") for t in ts)
    if not ts or states == {"not run"}:
        # Retired with the feature (e.g. the Developer platform, 20 Nov 2026): closed, not "unchecked".
        if register.get(bug_id, {}).get("status") == "Closed":
            return "Closed"
        return "Not run"
    if "open" in states:
        return "Regression" if fixed else "Open"
    if fixed:
        return "Verified fixed"
    # CI runs with KNOWN_BUGS=expect-fail: a bug that is really gone shows as an UNEXPECTED pass
    # (status "failed", not reproduced). An ordinary pass means the test did not expect the bug
    # there (another browser, intermittent defect), so it proves nothing.
    return "Fixed" if any(t["status"] == "failed" and t["bug"]["state"] == "not reproduced" for t in ts) else "Not run"


# Why a bug has no result in this run: derived from the test sources and the Playwright config.
ACCOUNT_RX = re.compile(r"performance/performance|billing/payments|documents/upload|notifications/email|flows/(guest|personalise|branding|signing-defaults|library-lifecycle)\.flow|security/(session|envelope-security|rate-limits)")
TEST_LINES = {}
for f in sorted((ROOT / "tests").rglob("*.ts")):
    for n, line in enumerate(f.read_text(encoding="utf-8").splitlines(), 1):
        for m in re.finditer(r"KNOWN_BUGS\.BUG(\d+)|test\('(?:[^']*\s)?BUG-(\d+)\b", line):
            TEST_LINES.setdefault(f"BUG-{m.group(1) or m.group(2)}", []).append((f.relative_to(ROOT).as_posix(), line))


# Bugs that need a real Stripe Checkout payment. Stripe's hCaptcha used to block it; since the Link
# opt-in is unticked (BIL-004 passes again) the check lives in BIL-007, which pays only on a Free
# workspace, so it runs once the scheduled downgrade has taken effect.
NEEDS_PAYMENT = {
    "BUG-25": "Checked inside BIL-007, which pays only when the workspace is on Free (it is on Team until the scheduled downgrade starts on 18 Dec 2026).",
}


INCONCLUSIVE = {
    "BUG-16": "Intermittent: did not appear this time, which does not prove it is fixed.",
    "BUG-28": "Safari (WebKit) only: this run checked it in Chromium, where it always worked. Retest in Safari.",
}


def why_not_run(bug_id):
    if by_bug.get(bug_id) and any(t["bug"]["state"] == "not reproduced" for t in by_bug[bug_id]):
        return INCONCLUSIVE.get(bug_id, "Its test passed, but was not expected to fail here: not proof of a fix.")
    if bug_id in NEEDS_PAYMENT:
        return NEEDS_PAYMENT[bug_id]
    src = TEST_LINES.get(bug_id)
    if not src:
        return "No automated test: found manually, check it by hand."
    if any("@data" in line for _, line in src):
        return "Write test (@data): skipped on push runs, runs only in the full run."
    if any(ACCOUNT_RX.search(path) for path, _ in src):
        return "Account journey: runs only in the full run (ends the shared session)."
    return "Test exists but its area did not report (area job failed or skipped)."


ids = sorted(set(register) | set(by_bug), key=lambda i: (len(i), i))
rows = []
for bid in ids:
    reg = register.get(bid, {})
    ts = by_bug.get(bid, [])
    dash = ts[0]["bug"] if ts else {}
    sev = reg.get("severity") or SEV.get(dash.get("severity", ""), "")
    st = status_of(bid)
    ev = "; ".join(f"{t['area']}: {t['file']}:{t['line']} ({t['project']}, {t['status']})" for t in ts)
    err = next((first_line(t.get("error")) for t in ts if t["bug"]["state"] == "open"), "")
    rows.append({
        "id": bid, "status": st, "severity": sev, "priority": reg.get("priority", ""),
        "module": reg.get("module", ""), "category": reg.get("category", ""),
        "summary": reg.get("description") or dash.get("summary", ""),
        "steps": reg.get("steps", ""), "expected": reg.get("expected") or dash.get("expected", ""),
        "actual": reg.get("actual", ""), "environment": reg.get("environment", ""),
        "evidence": ev or "no reproduction test in this run (opt-in / account-wide spec)", "error": err,
        "last_known": reg.get("status", ""),
        "fixed_on": (next((t["bug"]["fixed"] for t in ts if t["bug"].get("fixed")), "") if st == "Verified fixed"
                     else str(meta.get("runDate") or "")[:10] if st == "Fixed" else ""),
        "why_not": why_not_run(bid) if st == "Not run" else (reg.get("remarks", "") if st == "Closed" else ""),
    })
rows.sort(key=lambda r: (STATUS_ORDER.index(r["status"]), SEV_ORDER.index(r["severity"]) if r["severity"] in SEV_ORDER else 9, r["id"]))

# ----------------------------------------------------------------- other failures
others = []
for t in tests:
    if t.get("bug") or t["status"] not in ("failed", "flaky"):
        continue
    err = first_line(t.get("error")) or ("flaky: failed, then passed on retry" if t["status"] == "flaky" else "")
    others.append({
        "area": t["area"], "test": t["title"], "file": f"{t['file']}:{t['line']}", "project": t["project"],
        "status": t["status"], "retries": t.get("retries", 0),
        "kind": "Session / test data (not a product defect)" if SESSION_ERR.search(err) else "Needs triage",
        "error": err,
    })
others.sort(key=lambda r: (r["kind"], r["area"], r["test"]))

counts = Counter(r["status"] for r in rows)
newly_fixed = [r for r in rows if r["status"] == "Fixed"]
still_fixed = [r for r in rows if r["status"] == "Verified fixed"]
totals = Counter(t["status"] for t in tests)

# ------------------------------------------------------------------------ xlsx
HEAD = PatternFill("solid", fgColor="1F3864")
FILL = {"Regression": "F8CBAD", "Open": "FFE699", "Fixed": "C6E0B4", "Verified fixed": "E2EFDA", "Not run": "D9D9D9", "Closed": "EDEDED"}


def sheet(wb, title, headers, data, widths, status_col=None):
    ws = wb.create_sheet(title)
    ws.append(headers)
    for c in ws[1]:
        c.font, c.fill = Font(bold=True, color="FFFFFF"), HEAD
        c.alignment = Alignment(vertical="center", wrap_text=True)
    for r in data:
        ws.append(r)
    for i, w in enumerate(widths, 1):
        ws.column_dimensions[get_column_letter(i)].width = w
    for row in ws.iter_rows(min_row=2):
        for c in row:
            c.alignment = Alignment(vertical="top", wrap_text=True)
        if status_col is not None and row[status_col].value in FILL:
            row[status_col].fill = PatternFill("solid", fgColor=FILL[row[status_col].value])
    ws.freeze_panes = "B2"
    ws.auto_filter.ref = ws.dimensions
    return ws


wb = Workbook()
ws = wb.active
ws.title = "Summary"
info = [
    ("Application", meta.get("baseUrl") or ""), ("CI run", run_url), ("Commit", commit), ("Branch", meta.get("branch") or ""),
    ("Run date (UTC)", str(meta.get("runDate") or "")), ("Areas in this report", ", ".join(areas_found)),
    ("Areas missing (job failed before reporting)", ", ".join(missing) or "none"),
    ("Tests run", sum(totals.values())), ("Passed / failed / flaky / skipped",
        f"{totals['passed']} / {totals['failed']} / {totals['flaky']} / {totals['skipped']}"),
    ("", ""), ("BUG STATUS (from this run)", ""),
] + [(s, counts.get(s, 0)) for s in STATUS_ORDER] + [
    ("", ""), ("Other failures needing triage", sum(1 for o in others if o["kind"] == "Needs triage")),
    ("Other failures: session / test data", sum(1 for o in others if o["kind"] != "Needs triage")),
]
for k, v in info:
    ws.append([k, v])
ws.column_dimensions["A"].width = 46
ws.column_dimensions["B"].width = 80
for r in ws.iter_rows():
    r[0].font = Font(bold=True)
sheet(wb, "Bugs", ["Bug ID", "Status (this run)", "Severity", "Priority", "Module", "Category", "Issue description",
                   "Steps to reproduce", "Expected", "Actual", "Environment", "Evidence (this run)", "Error", "Last QA register status", "Why not run"],
      [[r["id"], r["status"], r["severity"], r["priority"], r["module"], r["category"], r["summary"], r["steps"],
        r["expected"], r["actual"], r["environment"], r["evidence"], r["error"], r["last_known"], r["why_not"]] for r in rows],
      [9, 16, 10, 9, 12, 18, 44, 46, 34, 38, 26, 44, 50, 18, 46], status_col=1)
sheet(wb, "Fixed bugs", ["Bug ID", "Result in this run", "First seen fixed", "Severity", "Module", "Issue description", "Evidence (this run)"],
      [[r["id"], "Found fixed" if r["status"] == "Fixed" else "Fixed earlier, still working", r["fixed_on"], r["severity"],
        r["module"], r["summary"], r["evidence"]] for r in newly_fixed + still_fixed],
      [9, 26, 16, 10, 14, 60, 60])
sheet(wb, "Other failures", ["Area", "Test", "File", "Project", "Result", "Retries", "Kind", "Error"],
      [[o["area"], o["test"], o["file"], o["project"], o["status"], o["retries"], o["kind"], o["error"]] for o in others],
      [14, 60, 40, 16, 9, 8, 30, 80])
wb.save(out / "QA_Bug_Report_CI.xlsx")

# -------------------------------------------------------------------- markdown
md = [f"# Bug report — CI run {commit}", ""]
if run_url:
    md.append(f"Run: {run_url}  ")
md += [f"Areas: {', '.join(areas_found)}" + (f" · **missing: {', '.join(missing)}**" if missing else ""), "",
       "| Status | Bugs |", "|---|---|"] + [f"| {s} | {counts.get(s, 0)} |" for s in STATUS_ORDER] + [""]
md += [f"## Open bugs found FIXED in this run ({len(newly_fixed)})", ""]
if newly_fixed:
    md += ["| Bug | Severity | Module | Summary |", "|---|---|---|---|"]
    md += [f"| {r['id']} | {r['severity']} | {r['module']} | {r['summary'][:110]} |" for r in newly_fixed]
    md += ["", "QA: record the date in src/helpers/bugs.ts. Until then the test job shows red, because the bug was expected to fail."]
else:
    md.append("None: every open bug that was checked is still present.")
md.append("")
for s in ("Regression", "Open"):
    sel = [r for r in rows if r["status"] == s]
    if sel:
        md += [f"## {s} ({len(sel)})", "", "| Bug | Severity | Module | Summary |", "|---|---|---|---|"]
        md += [f"| {r['id']} | {r['severity']} | {r['module']} | {r['summary'][:110]} |" for r in sel] + [""]
nr = [r for r in rows if r["status"] == "Not run"]
if nr:
    md += [f"## Not confirmed by this run ({len(nr)}): status unknown, not 'fixed'", "", "| Bug | Severity | Why not run |", "|---|---|---|"]
    md += [f"| {r['id']} | {r['severity']} | {r['why_not']} |" for r in nr] + [""]
cl = [r for r in rows if r["status"] == "Closed"]
if cl:
    md += [f"## Closed — feature removed ({len(cl)})", ""] + [f"- {r['id']}: {r['why_not']}" for r in cl] + [""]
if still_fixed:
    md += [f"## Fixed earlier and still working ({len(still_fixed)})", "", "| Bug | First seen fixed | Module | Summary |", "|---|---|---|---|"]
    md += [f"| {r['id']} | {r['fixed_on']} | {r['module']} | {r['summary'][:110]} |" for r in still_fixed] + [""]
nt = [o for o in others if o["kind"] == "Needs triage"]
md += [f"## Other failures needing triage ({len(nt)})", ""]
md += [f"- **{o['area']}** · {o['test']} — `{o['error'][:140]}`" for o in nt[:40]] or ["None."]
md.append("")
(out / "QA_Bug_Report_CI.md").write_text("\n".join(md), encoding="utf-8")
print("\n".join(md))
