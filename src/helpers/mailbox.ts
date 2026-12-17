import { env } from '../config/env';

/** One message found in the test mailbox. */
export interface MailHit {
  /** Address in the To header, lower case. */
  to: string;
  subject: string;
  receivedAt: Date;
  /** True when Gmail filed it under Spam. */
  spam: boolean;
}

/**
 * Finds messages that mention `text` in the test account's Gmail (Inbox, every label and Spam).
 *
 * READ-ONLY: each folder is opened with EXAMINE, so nothing is marked read, moved or deleted, and
 * only the headers of matching messages are fetched. Use a text unique to the test (a title with a
 * timestamp), so no other mail is ever touched. Needs GMAIL_USER + GMAIL_APP_PASSWORD.
 */
export async function findMail(text: string): Promise<MailHit[]> {
  const { ImapFlow } = (await import('imapflow')) as typeof import('imapflow');
  const client = new ImapFlow({
    host: env.gmail.host,
    port: env.gmail.port,
    secure: true,
    auth: { user: env.gmail.user, pass: env.gmail.appPassword },
    logger: false,
  });
  await client.connect();
  try {
    const hits: MailHit[] = [];
    for (const box of await client.list()) {
      if (box.specialUse !== '\\All' && box.specialUse !== '\\Junk') continue;
      await client.mailboxOpen(box.path, { readOnly: true });
      const uids = (await client.search({ gmraw: `newer_than:2d "${text}"` }, { uid: true })) || [];
      if (!uids.length) continue;
      for await (const m of client.fetch(uids, { envelope: true, internalDate: true }, { uid: true })) {
        for (const to of m.envelope?.to ?? []) {
          hits.push({
            to: (to.address ?? '').toLowerCase(),
            subject: m.envelope?.subject ?? '',
            receivedAt: new Date(m.internalDate ?? 0),
            spam: box.specialUse === '\\Junk',
          });
        }
      }
    }
    return hits;
  } finally {
    await client.logout().catch(() => undefined);
  }
}
