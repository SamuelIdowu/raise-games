import { expect, test, type Browser, type Page } from '@playwright/test';
import { createPlayer, makeModerator, query, signIn, type Player } from './fixtures';

/**
 * Tester feedback 2026-12-26: a direct challenge can be confirmed on a phone and the match
 * chat opens once it is accepted; a published tournament is visible to other players; the
 * community room for a game works between two players and can be moderated.
 * Flags are switched per suite; everything runs on one worker.
 */

/** Sets a nationwide stage 1 flag and returns what to put back (null: there was no row). */
async function setFlag(key: string, enabled: boolean): Promise<boolean | null> {
  const [row] = await query<{ id: string; enabled: boolean }>(
    `SELECT id, enabled FROM feature_flags WHERE key = $1 AND stage = '1' AND jurisdiction IS NULL`,
    [key],
  );
  if (row) await query(`UPDATE feature_flags SET enabled = $2 WHERE id = $1`, [row.id, enabled]);
  else
    await query(
      `INSERT INTO feature_flags (id, key, stage, jurisdiction, enabled)
       VALUES (gen_random_uuid(), $1, '1', NULL, $2)`,
      [key, enabled],
    );
  return row ? row.enabled : null;
}

async function restoreFlag(key: string, before: boolean | null) {
  if (before === null)
    await query(
      `DELETE FROM feature_flags WHERE key = $1 AND stage = '1' AND jurisdiction IS NULL`,
      [key],
    );
  else await setFlag(key, before);
}

async function as(browser: Browser, player: Player, width = 360): Promise<Page> {
  const context = await browser.newContext({ viewport: { width, height: 800 } });
  await signIn(context, player);
  return context.newPage();
}

async function say(page: Page, text: string) {
  await page.getByRole('textbox', { name: 'Message' }).fill(text);
  await page.getByRole('button', { name: 'Send message' }).click();
}

const chat = (page: Page) => page.getByRole('list', { name: 'Messages' });

/** Creates a direct challenge the way a player does, up to and including the confirm tap. */
async function challenge(page: Page, target: Player) {
  await page.goto('/play?create=1');
  const sheet = page.getByRole('dialog');
  await sheet.getByRole('radio', { name: 'One player' }).click();
  await sheet.getByRole('searchbox', { name: 'Player' }).fill(target.name);
  await sheet.getByRole('button', { name: new RegExp(target.name) }).click();
  await sheet.getByRole('button', { name: 'Review' }).click();
  const confirm = sheet.getByRole('button', { name: 'Confirm challenge' });
  // The reported bug: the button was pushed off the right edge of the sheet.
  await expect(confirm).toBeInViewport({ ratio: 1 });
  await confirm.click();
  await expect(page.getByText(`Challenge sent to ${target.name}`)).toBeVisible();
}

test.describe('direct challenge', () => {
  for (const width of [360, 1280]) {
    test(`confirm, accept and chat at ${width}px`, async ({ browser }) => {
      const a = await createPlayer('ch_a');
      const b = await createPlayer('ch_b');
      const pageA = await as(browser, a, width);
      await challenge(pageA, b);

      const pageB = await as(browser, b, width);
      await pageB.goto('/inbox');
      await expect(pageB.getByText(`${a.name} challenged you`).first()).toBeVisible({
        timeout: 20_000,
      });
      await pageB.goto('/play');
      const card = pageB.getByRole('article', { name: new RegExp(`from ${a.name}`) }).first();
      await card.getByRole('button', { name: 'Accept' }).click();
      await expect(pageB).toHaveURL(/\/matches\/[0-9a-f-]{36}/, { timeout: 30_000 });

      await pageA.goto(pageB.url());
      await expect(pageA.getByRole('heading', { name: 'Match chat' })).toBeVisible();
      const text = `room code soon ${Date.now()}`;
      await say(pageA, text);
      await expect(chat(pageB).getByText(text)).toBeVisible({ timeout: 10_000 });
      for (const p of [pageA, pageB]) await p.context().close();
    });
  }

  test('Review works when the games list arrives after the form opens', async ({ browser }) => {
    const a = await createPlayer('slow_a');
    const page = await as(browser, a);
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route(/\/games(\?|$)/, async (route) => {
      await held;
      await route.continue();
    });
    await page.goto('/play?create=1');
    const sheet = page.getByRole('dialog', { name: 'Create challenge' });
    const review = sheet.getByRole('button', { name: 'Review' });
    await expect(review).toBeDisabled();
    await expect(sheet.getByText('Loading games')).toBeVisible();
    release();
    await expect(review).toBeEnabled();
    // The long form scrolls inside the sheet with no visible bar, on the dialog or its body.
    const bars = await sheet.evaluate((dialog) =>
      [dialog, ...dialog.querySelectorAll<HTMLElement>('div, ul')]
        .filter((el) => el.scrollHeight > el.clientHeight + 1)
        .filter((el) => /auto|scroll/.test(getComputedStyle(el).overflowY))
        .map((el) => getComputedStyle(el).scrollbarWidth),
    );
    expect(bars.length).toBeGreaterThan(0);
    expect(new Set(bars)).toEqual(new Set(['none']));
    await review.click();
    await expect(sheet.getByRole('button', { name: 'Post challenge' })).toBeInViewport({
      ratio: 1,
    });
    await page.context().close();
  });

  test('a declined challenge leaves the list', async ({ browser }) => {
    const a = await createPlayer('dc_a');
    const b = await createPlayer('dc_b');
    const pageA = await as(browser, a);
    await challenge(pageA, b);
    const pageB = await as(browser, b);
    await pageB.goto('/play');
    const card = pageB.getByRole('article', { name: new RegExp(`from ${a.name}`) }).first();
    await card.getByRole('button', { name: 'Decline' }).click();
    await expect(pageB.getByText('Challenge declined')).toBeVisible();
    await expect(card).toHaveCount(0);
    for (const p of [pageA, pageB]) await p.context().close();
  });
});

test.describe('hosted tournament', () => {
  const FLAGS = ['tournaments', 'paid_tournaments', 'player_hosted_tournaments'];
  const before = new Map<string, boolean | null>();
  test.beforeAll(async () => {
    for (const key of FLAGS) before.set(key, await setFlag(key, true));
  });
  test.afterAll(async () => {
    for (const [key, value] of before) await restoreFlag(key, value);
  });

  test('a free event is listed for others at once; a paid one says it is in review', async ({
    browser,
  }) => {
    const host = await createPlayer('th_host');
    const other = await createPlayer('th_other');
    const page = await as(browser, host);
    const free = `Free cup ${host.name}`;
    await page.goto('/tournaments/new');
    await page.getByLabel('Title').fill(free);
    await page.getByRole('button', { name: 'Publish tournament' }).click();
    await expect(page.getByText('Tournament published')).toBeVisible();
    await expect(page).toHaveURL(/\/tournaments\/[0-9a-f-]{36}/, { timeout: 30_000 }); // first compile

    const pageO = await as(browser, other);
    await pageO.goto('/tournaments');
    await expect(pageO.getByText(free)).toBeVisible();

    const paid = `Paid cup ${host.name}`;
    await page.goto('/tournaments/new');
    await page.getByLabel('Title').fill(paid);
    await page.getByLabel(/Entry fee/).fill('500');
    await page.getByRole('button', { name: 'Submit for review' }).click();
    await expect(page.getByText('Sent for review')).toBeVisible();
    await page.goto('/tournaments');
    await expect(page.getByText(`“${paid}” is waiting for staff review.`)).toBeVisible();
    await page.getByRole('button', { name: 'See your events' }).click();
    await expect(page.getByText(paid)).toBeVisible();
    await pageO.reload();
    await expect(pageO.getByText(free)).toBeVisible();
    await expect(pageO.getByText(paid)).toHaveCount(0);
    for (const p of [page, pageO]) await p.context().close();
  });
});

test.describe('community room', () => {
  const FLAG = 'community.rooms';
  let before: boolean | null = null;
  test.beforeAll(async () => {
    before = await setFlag(FLAG, false);
  });
  test.afterAll(async () => {
    await restoreFlag(FLAG, before);
  });

  test('hidden when off; live between players; a moderator can remove and close', async ({
    browser,
  }) => {
    const a = await createPlayer('rm_a');
    const b = await createPlayer('rm_b');
    const mod = await createPlayer('rm_mod');
    await makeModerator(mod);

    const pageA = await as(browser, a);
    await pageA.goto('/community');
    await expect(pageA.getByRole('heading', { name: /page not found/i })).toBeVisible();

    await setFlag(FLAG, true);
    await pageA.goto('/community');
    await pageA
      .getByRole('main')
      .getByRole('link', { name: /efootball/i })
      .click();
    // The dev server compiles this page on its first visit.
    await expect(pageA).toHaveURL(/\/community\/[0-9a-f-]{36}$/, { timeout: 30_000 });
    const url = pageA.url();
    const pageB = await as(browser, b);
    await pageB.goto(url);
    await expect(pageB.getByRole('textbox', { name: 'Message' })).toBeVisible();

    const text = `anyone for a game ${Date.now()}`;
    await say(pageA, text);
    await expect(chat(pageB).getByText(text)).toBeVisible({ timeout: 10_000 });
    await expect(chat(pageB).getByRole('link', { name: a.name }).last()).toBeVisible();

    // Staff controls are only on the moderator's screen.
    await expect(pageB.getByRole('button', { name: 'Close room' })).toHaveCount(0);
    const pageM = await as(browser, mod, 1280);
    await pageM.goto(url);
    await chat(pageM)
      .getByRole('button', { name: `Message actions for message from ${a.name}` })
      .last()
      .click();
    await pageM.getByRole('menuitem', { name: 'Remove message' }).click();
    await expect(chat(pageB).getByText(text)).toHaveCount(0, { timeout: 10_000 });
    await expect(chat(pageB).getByText('Removed by a moderator').last()).toBeVisible();

    await pageM.getByRole('button', { name: 'Close room' }).click();
    try {
      await expect(pageB.getByText('This room is closed for now.')).toBeVisible({
        timeout: 10_000,
      });
      await expect(pageB.getByRole('textbox', { name: 'Message' })).toHaveCount(0);
    } finally {
      // The room is shared by every test run on this database: always reopen it.
      await query(`UPDATE conversations SET locked_at = NULL WHERE id = $1`, [
        url.split('/').pop(),
      ]);
    }
    for (const p of [pageA, pageB, pageM]) await p.context().close();
  });
});
