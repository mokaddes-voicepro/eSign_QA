import { expect, type APIRequestContext } from '@playwright/test';
import { env } from '../config/env';
import { API } from './api';
import { BUILDER_DRAFT } from './builderDraft';
import { requireData } from './precondition';
import { signatureRequestsLeft } from './quota';

/**
 * Helpers for the security specs (tests/security/*).
 *
 * Routes and API shapes were read from the app's own bundles and from the backend's
 * OpenAPI description on 8 Dec 2026 (which is publicly served — BUG-49).
 */

/** Signer API, reachable without a session: the token in the path is the only credential. */
export const SIGN_API = {
  session: (token: string) => `/api/sign/${token}`,
  pdf: (token: string) => `/api/sign/${token}/pdf`,
  consent: (token: string) => `/api/sign/${token}/consent`,
  viewed: (token: string) => `/api/sign/${token}/viewed`,
  decline: (token: string) => `/api/sign/${token}/decline`,
  value: (token: string, fieldId: string) => `/api/sign/${token}/fields/${fieldId}/value`,
  signature: (token: string, fieldId: string) => `/api/sign/${token}/fields/${fieldId}/signature`,
  complete: (token: string) => `/api/sign/${token}/complete`,
  otpSend: (token: string) => `/api/sign/${token}/otp/send`,
  otpVerify: (token: string) => `/api/sign/${token}/otp/verify`,
} as const;

/**
 * Pages that take a secret in the path. The app's own telemetry scrubber redacts exactly
 * these prefixes, so they are the routes whose tokens must never leak.
 */
export const TOKEN_PAGES = ['/sign/', '/reset-password/', '/verify-email/', '/accept-invite/', '/embed/'] as const;

/** A URL-safe random string the shape of a real 64-character signing token. */
export function randomToken(length = 64): string {
  const abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  return Array.from({ length }, () => abc[Math.floor(Math.random() * abc.length)]).join('');
}

/**
 * Credential-shaped strings that must never ship to a browser. Publishable keys (pk_live_…)
 * are public by design and not listed; "sk_test_…" with an ellipsis in the API docs page is
 * not matched because real keys are 16+ alphanumerics.
 */
export const SECRET_PATTERNS: ReadonlyArray<[string, RegExp]> = [
  ['Stripe secret key', /\b[sr]k_(live|test)_[A-Za-z0-9]{16,}/],
  ['Stripe webhook secret', /\bwhsec_[A-Za-z0-9]{16,}/],
  ['AWS access key', /\bAKIA[0-9A-Z]{16}\b/],
  ['Private key', /-----BEGIN (RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['JSON Web Token', /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ['Slack token', /\bxox[baprs]-[A-Za-z0-9-]{10,}/],
  ['GitHub token', /\bgh[pousr]_[A-Za-z0-9]{36}\b/],
  ['Database URL with password', /\b(postgres(ql)?|mysql|mongodb(\+srv)?|redis):\/\/[^\s"'/:]+:[^\s"'@]+@/],
];

/** Names of every secret pattern found in `text`. */
export function findSecrets(text: string): string[] {
  return SECRET_PATTERNS.filter(([, re]) => re.test(text)).map(([name]) => name);
}

/**
 * `text` plus up to three rounds of URL- and base64-decoding, so a token hidden in an
 * encoded analytics payload (e.g. Stripe's fraud beacon) is still found.
 */
export function decodedVariants(text: string): string {
  const variants = [text];
  let current = text;
  for (let i = 0; i < 3; i++) {
    try {
      current = decodeURIComponent(current);
      variants.push(current);
    } catch {
      /* not URL-encoded */
    }
    const b64 = current.replace(/[^A-Za-z0-9+/=_-]/g, '');
    if (b64.length >= 16) {
      current = Buffer.from(b64, 'base64').toString('utf8');
      variants.push(current);
    }
  }
  return variants.join('\n');
}

/** The test account's own mailbox with a +tag, so signing invitations never reach anyone else. */
export function aliasEmail(tag: string): string {
  return env.user.email.replace('@', `+${tag}@`);
}

export interface EnvelopeRecipient {
  id: string;
  name: string;
  email: string;
  otp: boolean;
  /** Ids of the fields assigned to this recipient. */
  fieldIds: string[];
  /** Id of this recipient's required signature or text field. */
  requiredFieldId: string;
}

export interface SecurityEnvelope {
  id: string;
  title: string;
  recipients: EnvelopeRecipient[];
}

export interface RecipientSpec {
  /** Mailbox +tag, e.g. "qa-sec-a". */
  tag: string;
  name: string;
  otp?: boolean;
}

async function ok(response: Awaited<ReturnType<APIRequestContext['get']>>, what: string): Promise<unknown> {
  expect(response.ok(), `${what} answered ${response.status()}: ${(await response.text()).slice(0, 200)}`).toBe(true);
  return response.status() === 204 ? null : response.json();
}

/**
 * Sends a real envelope for the security tests: a copy of the fixed builder draft
 * (Recipient 1 keeps its Signature, Full Name, Date Signed and Checkbox fields), with
 * every recipient on a +alias of the test account's own mailbox. Further recipients get
 * one required text field each. Consumes ONE signature request.
 *
 * Every invitation goes to the account's own inbox. Call deleteEnvelope() in afterAll.
 */
export async function createSentEnvelope(request: APIRequestContext, title: string, recipients: RecipientSpec[]): Promise<SecurityEnvelope> {
  const list = (await (await request.get(API.documents)).json()) as { id: string; title: string; is_template: boolean; deleted_at: string | null }[];
  const draft = list.find((d) => d.title === BUILDER_DRAFT && !d.is_template && !d.deleted_at);
  requireData(draft, `the fixed builder draft "${BUILDER_DRAFT}" is missing (any builder spec re-creates it)`);
  const quota = await signatureRequestsLeft(request);
  requireData(quota.left > 0, `no signature request is left this month to send a test envelope (${quota.plan})`);

  const copy = (await ok(await request.post(`${API.document(draft.id)}/duplicate`, { data: { title } }), 'duplicate the builder draft')) as { id: string };
  const id = copy.id;
  try {
    const [first] = (await ok(await request.get(`${API.document(id)}/recipients`), 'list recipients')) as { id: string }[];
    const ids: string[] = [];
    for (const [i, r] of recipients.entries()) {
      const data = { name: r.name, email: aliasEmail(r.tag), otp_enabled: Boolean(r.otp) };
      if (i === 0) {
        await ok(await request.patch(`${API.document(id)}/recipients/${first.id}`, { data }), 'update Recipient 1');
        ids.push(first.id);
      } else {
        const created = (await ok(
          await request.post(`${API.document(id)}/recipients`, { data: { ...data, role: 'sign', signing_order: i + 1 } }),
          `add recipient ${i + 1}`,
        )) as { id: string };
        ids.push(created.id);
        await ok(
          await request.post(`${API.document(id)}/fields`, {
            data: { recipient_id: created.id, type: 'text', label: `QA field ${i + 1}`, required: true, page_number: 1, x: 60, y: 40 + i * 50, width: 180, height: 32 },
          }),
          `add a field for recipient ${i + 1}`,
        );
      }
    }
    await ok(await request.post(`${API.document(id)}/send`), 'send the envelope');

    const fields = (await ok(await request.get(`${API.document(id)}/fields`), 'list fields')) as { id: string; recipient_id: string; type: string; required: boolean }[];
    return {
      id,
      title,
      recipients: recipients.map((r, i) => {
        const own = fields.filter((f) => f.recipient_id === ids[i]);
        const required = own.find((f) => f.required);
        requireData(required, `recipient ${i + 1} of the test envelope has no required field`);
        return { id: ids[i], name: r.name, email: aliasEmail(r.tag), otp: Boolean(r.otp), fieldIds: own.map((f) => f.id), requiredFieldId: required.id };
      }),
    };
  } catch (error) {
    await deleteEnvelope(request, id).catch(() => undefined);
    throw error;
  }
}

/**
 * Issues a fresh signing link for one recipient WITHOUT e-mailing it ("Copy link" in the
 * workflow). It replaces any link that recipient had. Returns the token (the path segment).
 */
export async function issueSigningToken(request: APIRequestContext, envelopeId: string, recipientId: string): Promise<string> {
  const body = (await ok(await request.post(`${API.document(envelopeId)}/recipients/${recipientId}/resend?notify=false`), 'issue a signing link')) as { signing_link: string };
  const token = /\/sign\/([^/?#]+)/.exec(body.signing_link)?.[1];
  expect(token, 'the copy-link endpoint returns a /sign/<token> URL').toBeTruthy();
  return token!;
}

/** Voids (if still open), trashes and permanently deletes an envelope; proves it is gone. */
export async function deleteEnvelope(request: APIRequestContext, id: string): Promise<void> {
  const current = await request.get(API.document(id));
  if (current.status() === 404) return;
  const { status } = (await current.json()) as { status: string };
  if (!['voided', 'completed', 'declined', 'draft', 'prepared'].includes(status)) {
    await request.post(`${API.document(id)}/void?reason=${encodeURIComponent('QA security test cleanup')}`);
  }
  await request.post(`${API.document(id)}/trash`);
  const purge = await request.delete(`${API.document(id)}?permanent=true`);
  expect([200, 204, 404], `permanent delete of the test envelope answered ${purge.status()}`).toContain(purge.status());
  expect((await request.get(API.document(id))).status(), 'the test envelope is gone after cleanup').toBe(404);
}
