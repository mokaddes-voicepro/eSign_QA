import { expect, type APIRequestContext, type Page } from '@playwright/test';
import { API } from './api';
import type { ContactsPage, ContactInput } from '../pages/ContactsPage';

export type ApiContact = { id: string; name: string; email: string; title: string | null };

/** Every contact in the workspace. The API returns 50 a page by default, so read it page by page. */
export async function fetchAllContacts<T = ApiContact>(request: APIRequestContext): Promise<T[]> {
  const limit = 200;
  const all: T[] = [];
  for (;;) {
    const response = await request.get(`${API.contacts}?limit=${limit}&offset=${all.length}`);
    expect(response.status(), 'contacts API').toBe(200);
    const { items, total } = (await response.json()) as { items: T[]; total: number };
    all.push(...items);
    if (items.length === 0 || all.length >= total) return all;
  }
}

export async function listContacts(page: Page): Promise<ApiContact[]> {
  return fetchAllContacts(page.request);
}

/**
 * Returns the id of the contact with `input.email`, creating it through the UI only if it
 * does not exist yet — fixed test contacts are reused, so runs do not pile up records.
 */
export async function ensureContact(page: Page, contactsPage: ContactsPage, input: ContactInput): Promise<string> {
  const find = async () => (await listContacts(page)).find((c) => c.email === input.email)?.id;
  const existing = await find();
  if (existing) return existing;
  await contactsPage.goto();
  await contactsPage.createContact(input);
  let id: string | undefined;
  await expect.poll(async () => (id = await find()), { message: `contact ${input.email} was not created` }).toBeTruthy();
  return id!;
}
