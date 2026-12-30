import { expect, test } from '@playwright/test';
import { createPlayer, signIn } from './fixtures';

/** The landing page is open to everyone; going to the app from it is the visitor's choice. */

test('a signed-in player can stay on the landing page and open the app from it', async ({
  page,
  context,
}) => {
  await signIn(context, await createPlayer('land'));
  await page.goto('/');

  // Shown only once the session has been read, which is when the old redirect fired.
  const main = page.getByRole('main');
  await expect(main.getByRole('link', { name: 'Open app' }).first()).toBeVisible();
  await expect(main.getByRole('link', { name: 'Create free account' })).toHaveCount(0);
  await page.waitForTimeout(2_000);
  await expect(page).toHaveURL(/:\d+\/$/);

  await main.getByRole('link', { name: 'Open app' }).first().click();
  await expect(page).toHaveURL(/\/home$/);
});

test('a signed-out visitor is offered sign-up', async ({ page }) => {
  await page.goto('/');
  const start = page.getByRole('main').getByRole('link', { name: 'Start playing now!' }).first();
  await expect(start).toHaveAttribute('href', /^\/onboarding\//);
});
