import { expect, test } from '@playwright/test';
import { login } from './helpers';

// FR-UIDS-011 (#148): every header button stays on screen at phone widths, with
// the editor tray (shown while documents are open) as well. FR-UIDS-031 (#321): the phone header's
// right-hand group is redraw (while a terminal shows), file explorer, editor tray, to-do and
// messenger (FR-UIDS-023 AC-7); none of them shrinks, the workspace name does (AC-6).
const ORIGIN = 'https://localhost:2222';
const isPhoneProject = (project: { use: { isMobile?: boolean; hasTouch?: boolean } }) =>
  Boolean(project.use.isMobile || project.use.hasTouch);

test.describe('mobile header fit', () => {
  test.use({ baseURL: ORIGIN, ignoreHTTPSErrors: true });

  test('FR-UIDS-011 AC-3, FR-UIDS-031 AC-6: header buttons fit at 412, 375, 360 and 320 px', async ({ page }, testInfo) => {
    test.skip(!isPhoneProject(testInfo.project), 'Phone projects only');
    await login(page);
    await page.waitForSelector('.header-right button', { timeout: 20000 });
    for (const width of [412, 375, 360, 320]) {
      await page.setViewportSize({ width, height: 800 });
      await page.waitForTimeout(300);
      // A copy of a header button stands in for the editor tray button.
      const measured = await page.evaluate(() => {
        const right = document.querySelector('.header-right')!;
        const extra = right.querySelector('button')!.cloneNode(true) as HTMLElement;
        extra.setAttribute('data-e2e-extra', 'true');
        right.insertBefore(extra, right.firstChild);
        const edges = [...right.querySelectorAll('button')].map((b) => Math.round(b.getBoundingClientRect().right));
        const sizes = [...right.querySelectorAll('button')].map((b) => Math.round(b.getBoundingClientRect().width));
        extra.remove();
        return { vw: window.innerWidth, maxRight: Math.max(...edges), count: edges.length, sizes };
      });
      console.log(`width ${width}: ${JSON.stringify(measured)}`);
      // Redraw, file explorer, the tray stand-in, to-do and messenger.
      expect(measured.count, 'five buttons measured').toBeGreaterThanOrEqual(5);
      expect(measured.maxRight, `buttons end inside ${width} px`).toBeLessThanOrEqual(measured.vw);
      // 32 px is the narrowest face (FR-UIDS-011 AC-2); smaller means the row squeezed a button.
      expect(Math.min(...measured.sizes), `no button is squeezed at ${width} px`).toBeGreaterThanOrEqual(32);
    }
  });

  // FR-MEM-022 AC-7: the memory index indicator would push the last buttons off a phone header
  // (14 px over at 360 px), so the mobile layout leaves it out. The server is made to answer a long
  // reindex so the indicator would show if it were drawn.
  test('FR-MEM-022 AC-7: a busy memory index draws nothing on a phone header, and the buttons still fit', async ({ page }, testInfo) => {
    test.skip(!isPhoneProject(testInfo.project), 'Phone projects only');
    await page.route('**/api/memory/search-status', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        state: 'indexing', analyzer: 'kiwi', progress: { done: 6200, total: 20000 },
        since: new Date().toISOString(), busySince: new Date().toISOString(), busyElapsedMs: 60000, reason: null,
      }),
    }));
    await login(page);
    await page.waitForSelector('.header-right button', { timeout: 20000 });
    for (const width of [412, 375, 360, 320]) {
      await page.setViewportSize({ width, height: 800 });
      await page.waitForTimeout(300);
      await expect(page.locator('.memory-index-pill'), `no indicator at ${width} px`).toHaveCount(0);
      const measured = await page.evaluate(() => {
        const edges = [...document.querySelectorAll('.header-right button')].map((b) => Math.round(b.getBoundingClientRect().right));
        return { vw: window.innerWidth, maxRight: Math.max(...edges) };
      });
      expect(measured.maxRight, `buttons end inside ${width} px`).toBeLessThanOrEqual(measured.vw);
    }
  });
});
