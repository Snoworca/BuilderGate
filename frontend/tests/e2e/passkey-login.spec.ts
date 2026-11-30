import { expect, test, type Page } from '@playwright/test';
import { login } from './helpers';

// FR-PASSKEY-001 AC-1 AC-2 AC-4 AC-8: register a passkey in Settings with Chrome's virtual
// authenticator, then sign in with it from the login screen, then remove it. Chromium only:
// the virtual authenticator is a CDP feature.

async function addVirtualAuthenticator(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  return { cdp, authenticatorId };
}

async function openSettings(page: Page) {
  await page.getByTitle('설정', { exact: true }).click();
  await expect(page.getByRole('heading', { name: '설정', exact: true })).toBeVisible();
}

test.describe('FR-PASSKEY-001 passkey login', () => {
  test('register in Settings, sign in with the passkey, remove it', async ({ page, browserName }, testInfo) => {
    test.skip(browserName !== 'chromium' || testInfo.project.name !== 'Desktop Chrome', 'virtual authenticator is Chromium-only');

    const { cdp, authenticatorId } = await addVirtualAuthenticator(page);
    await login(page);

    // the login screen offers no passkey while none is registered for this host
    const before = await page.evaluate(async () => (await fetch('/api/auth/passkey/status')).json());
    expect(before).toEqual({ supported: true, available: false });

    await openSettings(page);
    const card = page.getByTestId('passkey-card');
    await card.scrollIntoViewIfNeeded();
    await expect(page.getByTestId('passkey-name')).toHaveValue('BuilderGate');
    await expect(page.getByTestId('passkey-empty')).toBeVisible();

    await page.getByTestId('passkey-add').click();
    const list = page.getByTestId('passkey-list');
    await expect(list).toContainText('BuilderGate', { timeout: 15000 });
    await expect(list).toContainText('localhost');

    const { credentials } = await cdp.send('WebAuthn.getCredentials', { authenticatorId });
    expect(credentials).toHaveLength(1);
    expect(credentials[0].isResidentCredential).toBe(true);
    expect(credentials[0].rpId).toBe('localhost');

    // sign out by dropping the stored token, then sign in with the passkey alone
    await page.evaluate(() => localStorage.clear());
    await page.goto('/');
    const passkeyButton = page.getByTestId('passkey-login-button');
    await expect(passkeyButton).toBeVisible({ timeout: 10000 });
    await expect(page.locator('input[type="password"]')).toBeVisible();
    await passkeyButton.click();
    await page.waitForSelector('.workspace-screen', { timeout: 15000 });

    // remove it again so the run leaves nothing behind
    await openSettings(page);
    await page.getByTestId('passkey-card').getByRole('button', { name: '삭제' }).click();
    await page.getByRole('dialog').getByRole('button', { name: '삭제' }).click();
    await expect(page.getByTestId('passkey-empty')).toBeVisible({ timeout: 10000 });

    const after = await page.evaluate(async () => (await fetch('/api/auth/passkey/status')).json());
    expect(after).toEqual({ supported: true, available: false });
    await page.screenshot({ path: '../.playwright-mcp/passkey-login-done.png' });
  });
});
