import { test, expect } from '../../src/fixtures/test';
import { clickUntilVisible, waitForHydration } from '../../src/helpers/wait';
import { API } from '../../src/helpers/api';

/** UF-39 — a user edits their profile, sees it persist, and the change is reverted. */
test.describe('Flow · Account profile', () => {
  test('UF-39 time zone change saves, persists and reverts @flow', async ({ profilePage, page }) => {
    const field = profilePage.timeZoneSelect;
    const savedZone = async (): Promise<string> => (await (await page.request.get(API.me)).json()).timezone ?? '';
    /* While the page hydrates React can replace the form (for a moment there are two "Time zone"
       fields, then one empty one) before the saved value is filled in. Use the field only once it
       is alone and shows the value the API has. */
    const open = async (expected: string) => {
      await profilePage.goto();
      await expect(field).toHaveCount(1);
      await expect(field).toHaveValue(expected);
    };
    const original = await savedZone();
    await open(original);
    const isSelect = (await field.evaluate((el) => el.tagName)) === 'SELECT';
    const next = original === 'Europe/London' ? 'America/New_York' : 'Europe/London';

    const setValue = async (value: string) => {
      if (isSelect) await field.selectOption(value);
      else {
        await field.fill(value);
        await field.press('Tab');
      }
    };

    try {
      await test.step('Save enables only when the form is dirty', async () => {
        await expect(profilePage.saveButton).toBeDisabled();
        /* Typing before hydration is discarded (TEST_PLAN R3): retry until the form registers it as dirty. */
        await expect(async () => {
          if (!isSelect) await field.fill('');
          await setValue(next);
          await expect(profilePage.saveButton).toBeEnabled({ timeout: 3_000 });
        }).toPass({ timeout: 20_000 });
      });

      await test.step('save and confirm', async () => {
        await profilePage.saveButton.click();
        await expect(profilePage.saveButton).toBeDisabled({ timeout: 10_000 });
      });

      await test.step('value persists after reload', async () => {
        await expect.poll(savedZone, { message: 'time zone was not saved' }).toBe(next);
        await open(next);
      });
    } finally {
      await test.step('revert', async () => {
        const current = await savedZone();
        if (current !== original) {
          await open(current);
          await setValue(original);
          await profilePage.saveButton.click();
          await expect(profilePage.saveButton).toBeDisabled({ timeout: 10_000 });
          await expect.poll(savedZone, { message: 'time zone was not reverted' }).toBe(original);
        }
      });
    }
  });

  test('ACC-012 a notification preference persists after reload and reverts @flow', async ({ page }) => {
    /* An off-by-default, low-impact event: no e-mail is triggered by toggling it. */
    const toggle = page.getByRole('switch', { name: 'Weekly activity summary' });
    /* Preferences load client-side after hydration ("Loading your notification preferences…"). */
    const open = async () => {
      await waitForHydration(page);
      await expect(toggle).toBeVisible({ timeout: 30_000 });
    };
    await page.goto('/account/notifications', { waitUntil: 'domcontentloaded' });
    await open();
    const was = (await toggle.getAttribute('aria-checked')) === 'true';
    const set = async (on: boolean) =>
      expect(async () => {
        if (((await toggle.getAttribute('aria-checked')) === 'true') !== on) await toggle.click();
        await expect(toggle).toHaveAttribute('aria-checked', String(on), { timeout: 3_000 });
      }).toPass({ timeout: 20_000 });
    try {
      await set(!was);
      await expect(async () => {
        await page.reload({ waitUntil: 'domcontentloaded' });
        await open();
        await expect(toggle).toHaveAttribute('aria-checked', String(!was), { timeout: 5_000 });
      }, 'preference was not saved').toPass({ timeout: 60_000 });
    } finally {
      await set(was);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await open();
      await expect(toggle).toHaveAttribute('aria-checked', String(was));
    }
  });

  test('ACC-006 UF-40 adopt a typed signature, see it as default, then remove it @flow @data', async ({ profilePage, page }) => {
    await profilePage.goto();
    const region = page.getByRole('region', { name: 'Signatures' });
    await expect(region).toBeVisible();
    /* Existing signatures are left alone: the test removes only the one it adopts (the newest, made Default). */
    const removeButtons = region.getByRole('button', { name: 'Remove' });
    const before = await removeButtons.count();
    const dialog = page.getByRole('dialog', { name: 'Adopt your signature' });
    try {
      await clickUntilVisible(region.getByRole('button', { name: 'Add signature' }), dialog);
      await dialog.getByRole('tab', { name: 'Type' }).click();
      await expect(dialog.getByRole('textbox', { name: 'Typed signature text' })).not.toHaveValue('');
      await dialog.getByRole('button', { name: 'Adopt signature' }).click();
      await expect(dialog).toBeHidden();
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(removeButtons).toHaveCount(before + 1, { timeout: 20_000 });
      await expect(region.getByText(/Typed · adopted/).first()).toBeVisible();
      await expect(region.getByText('Default', { exact: true })).toBeVisible();
    } finally {
      if ((await removeButtons.count()) > before) {
        /* A newly adopted signature becomes the Default: remove that entry. */
        const confirm = page.getByRole('dialog', { name: 'Remove this signature?' });
        const ownRemove = region.getByText('Default', { exact: true })
          .locator('xpath=ancestor::*[.//button[normalize-space()="Remove"]][1]')
          .getByRole('button', { name: 'Remove' });
        await clickUntilVisible(ownRemove, confirm);
        await confirm.getByRole('button', { name: 'Remove', exact: true }).click();
        await expect(removeButtons).toHaveCount(before, { timeout: 20_000 });
      }
    }
  });
});
