# Bug report — CI run 

Areas: account, chromium, cross-browser

| Status | Bugs |
|---|---|
| Regression | 1 |
| Open | 11 |
| Fixed | 8 |
| Not run | 3 |
| Verified fixed | 27 |
| Closed | 1 |

## Regression (1)

| Bug | Severity | Module | Summary |
|---|---|---|---|
| BUG-01 | Major | Prepare | Field label/placeholder text is unreadable when the document page has a black background. |

## Open (11)

| Bug | Severity | Module | Summary |
|---|---|---|---|
| BUG-34 | Blocker | Prepare | Every envelope PDF fails to load: GET /api/proxy/documents/{id}/pdf returns 500 for all six drafts, so the bui |
| BUG-10 | Critical | Templates | Delete (and Archive) on a template does nothing — no request, no confirmation, template stays. |
| BUG-03 | Major | Signer | Preview cannot show how all recipients will see the document. |
| BUG-39 | Major | Account | Members cannot be invited: POST /api/proxy/invitations returns 503 and the toast shows the internal backend ad |
| BUG-49 | Moderate |  | The backend API description is public: anonymous GET /api/openapi.json returns the full OpenAPI spec (567 KB,  |
| BUG-09 | Minor | Workflow | Recipients can be edited inline in the Workflow step as well as in Manage recipients. |
| BUG-19 | Minor | Platform | Label in Name (WCAG 2.5.3): accessible names omit visible text on the logo link ('eSignPro home'), the global- |
| BUG-22 | Minor | Transport | Server software and version disclosed in HTTP response headers. |
| BUG-48 | Minor |  | The API accepts state-changing requests sent with a foreign Origin header (e.g. PUT /api/proxy/me/appearance f |
| BUG-50 | Minor |  | Responses served straight from the backend (/api/sign/{token}, /api/sign/{token}/pdf, /api/docs, /api/openapi. |
| BUG-51 | Minor |  | Logout CSRF: a form on any other website that POSTs to /api/auth/logout signs the visitor out (the browser dro |

## Not checked by this run (3): status unknown, not 'fixed'

| Bug | Severity | Why not run |
|---|---|---|
| BUG-25 | Major | Needs a real paid upgrade through Stripe Checkout; Stripe's hCaptcha blocks automation (see BIL-004). Check by hand. |
| BUG-26 | Minor | Test exists but its area did not report (area job failed or skipped). |
| BUG-27 | Minor | Test exists but its area did not report (area job failed or skipped). |

## Closed — feature removed (1)

- BUG-18: DEV-014. Closed 20 Nov 2026: the Developer platform (incl. webhooks UI) was removed from the product; test and scenario retired.

## Fixed — record the date in src/helpers/bugs.ts (8)

BUG-07, BUG-24, BUG-28, BUG-43, BUG-47, BUG-16, BUG-31, BUG-42

## Other failures needing triage (4)

- **account** · BIL-004 adds a card through Stripe Checkout and lists it as a payment method — `Error: Stripe did not accept the card (the payment dialog stayed open). Stripe showed an hCaptcha challenge (anti-bot), which automation can`
- **account** · DOC-009 / DOC-022 library "Upload & prepare" creates a draft, or is refused when the quota is used up — `Error: The new draft consumed one signature request`
- **chromium** · UF-19 sender places, configures and previews a field — `Error: BUG-03: no "All recipients" preview`
- **chromium** · field labels are readable on a white page — `Error: field label contrast on rgb(255,255,255) is 1.17:1 (text rgb(232, 237, 255) @ 1, field rgb(255, 255, 255)); expected ≥ 3:1`
