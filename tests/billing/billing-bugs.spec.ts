import { test, expect } from '../../src/fixtures/test';
import { KNOWN_BUGS, knownBug, expectOpenBugsToFail } from '../../src/helpers/bugs';
import { requireData } from '../../src/helpers/precondition';
import { API } from '../../src/helpers/api';

/**
 * Billing defects found by hand during the 18 Nov payment tests. Read-only: nothing is
 * confirmed, charged or changed (the Change plan dialog is closed without switching).
 * BUG-25 (an upgrade charged the full month instead of the previewed proration) is NOT here:
 * it needs a real Stripe Checkout payment, which Stripe's hCaptcha blocks for automation
 * (see BIL-004); it stays "Not run" in the bug report with that reason.
 */
test.describe('Billing · reported defects @bug', () => {
  test.beforeEach(async ({ billingPage }) => {
    await billingPage.goto();
  });

  test('BUG-26 a downgrade says it takes effect at the end of the period, not "immediately"', knownBug(KNOWN_BUGS.BUG26), async ({ billingPage, page }) => {
    expectOpenBugsToFail();
    const usage = await (await page.request.get(API.billingUsage)).json();
    requireData(usage.plan_code !== 'free', 'a downgrade needs a paid plan (the workspace is on Free)');

    await billingPage.openChangePlan();
    await billingPage.planOption('Free').click();
    await expect(billingPage.planOption('Free')).toHaveAttribute('aria-pressed', 'true');
    const dialog = billingPage.planDialog;
    await expect(dialog.getByText(/Nothing · you keep .+ until then/), 'the preview says the downgrade is scheduled').toBeVisible();
    await expect(dialog.getByText(/applies immediately/i), 'a scheduled downgrade must not say "Applies immediately"').toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
  });

  test('BUG-27 Recent charges lists the collected invoices', knownBug(KNOWN_BUGS.BUG27), async ({ page }) => {
    expectOpenBugsToFail();
    const paid = page.getByRole('table').getByText('Paid', { exact: true });
    await expect(page.getByRole('heading', { name: 'Recent charges' })).toBeVisible();
    const count = await paid.count();
    requireData(count > 0, 'no Paid invoice exists yet, so there is nothing for Recent charges to show');
    await expect(page.getByText('No charges yet'), `${count} paid invoice(s) are listed, so Recent charges cannot be empty`).toBeHidden();
  });
});
