import { expect, test } from '@playwright/test';

test('queue page loads with the storm banner, labelled as a local preview, without errors', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await page.goto('/');
  await expect(page.getByText(/local preview · simulated clock · not a jira site/i)).toBeVisible();
  for (const tab of ['Storm', 'History', 'Settings']) await expect(page.getByText(tab, { exact: true }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Review storm' })).toBeVisible();
  await expect(page.getByText(/Login & SSO · peak \d+ requests/).first()).toBeVisible();
  expect(errors).toEqual([]);
});
