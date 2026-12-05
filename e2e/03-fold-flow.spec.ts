import { expect, test } from '@playwright/test';

// The judged flow end to end on the seeded demo fixture: review → refusals with reasons → one approval → fold done.
// Runs last (file order) because it folds the one seeded storm.
test('review shows folds and reasoned refusals; one approval folds every request with zero failures', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Review storm' }).click();

  await expect(page.getByText('164 fold · 23 refused')).toBeVisible();
  await expect(page.getByText(/the score can only refuse inside it/i)).toBeVisible();
  await expect(page.getByText(/Opened before the storm began/)).toBeVisible();
  await expect(page.getByText(/Already linked to an issue/)).toBeVisible();

  // Nothing is written before the confirmation press.
  await page.getByRole('button', { name: 'Approve fold…' }).click();
  await expect(page.getByText(/0 done/)).toHaveCount(0);
  await page.getByRole('button', { name: 'Approve fold', exact: true }).click();

  await expect(page.getByText('164 done · 0 skipped · 0 failed')).toBeVisible({ timeout: 75_000 });
  await expect(page.getByText(/linked · replied · waiting on SUP-\d+/).first()).toBeVisible();
});
