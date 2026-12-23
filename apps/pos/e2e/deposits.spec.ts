import { expect, test } from '@playwright/test';
import { ensureSessionOpen, login, navLink, resetStorage } from './helpers';

/**
 * Acomptes sur devis (0.6.0) : acompte CB encaissé hors CA sur le devis DV-2026-0042 (60,60 €),
 * puis solde : le devis importé est réglé par l'acompte imputé d'office + CB pour le reste.
 */
test.beforeEach(async ({ page }) => {
  await resetStorage(page);
  await login(page);
  await ensureSessionOpen(page);
});

test('acompte CB sur devis puis solde : acompte imputé, reste en CB', async ({ page }) => {
  await page.getByTestId('customer-button').click();
  await page.getByTestId('customer-search-input').fill('Mairie');
  await page.getByTestId('customer-result').first().click();

  // 1. Acompte de 20,00 € en CB sur le devis.
  await page.getByTestId('quotes-button').click();
  await page.getByTestId('quote-deposit').first().click();
  const dialog = page.getByTestId('deposit-dialog');
  await expect(dialog).toBeVisible();
  await page.getByTestId('deposit-method-cb').click();
  await page.getByTestId('deposit-amount').fill('20');
  await page.getByTestId('deposit-submit').click();
  await expect(page.getByTestId('deposit-done')).toBeVisible();
  await expect(page.getByTestId('deposit-code')).toHaveText(/^ACP-[A-Z0-9-]+-\d{6}$/);
  await page.getByTestId('deposit-close').click();
  await expect(dialog).toBeHidden();

  // 2. Le devis affiche l'acompte disponible ; import puis encaissement du solde.
  await expect(page.getByTestId('quote-deposit-available').first()).toContainText('20,00');
  await page.getByTestId('import-quote').first().click();
  await page.getByTestId('checkout-button').click();
  await expect(page.getByTestId('payment-sheet')).toBeVisible();
  await expect(page.getByTestId('payment-list')).toContainText('Acompte');
  await expect(page.getByTestId('remaining')).toHaveText(/40,48/); // 60,48 (lignes du devis recalculées) − 20,00
  await page.getByTestId('pay-cb').click();
  await expect(page.getByTestId('remaining')).toHaveText(/0,00/);
  await page.getByTestId('validate-payment').click();
  await expect(page.getByTestId('checkout-success')).toBeVisible();
  await page.getByTestId('close-success').click();

  // 3. Lecture X : section acomptes (hors CA) avec versé et imputé.
  await navLink(page, 'Rapports').click();
  await page.getByTestId('x-read').click();
  const preview = page.getByTestId('report-preview');
  await expect(preview).toContainText('Acomptes');
  await expect(preview).toContainText('20,00');
});

test('réponse perdue : acompte repris après rechargement, compté une seule fois', async ({
  page,
}) => {
  await page.getByTestId('customer-button').click();
  await page.getByTestId('customer-search-input').fill('Mairie');
  await page.getByTestId('customer-result').first().click();
  await page.getByTestId('quotes-button').click();
  await page.getByTestId('quote-deposit').first().click();
  await page.getByTestId('deposit-method-cash').click();
  await page.getByTestId('deposit-amount').fill('20');
  await page.evaluate(() => localStorage.setItem('pos.mock.loseDepositResponse', '1'));
  await page.getByTestId('deposit-submit').click();
  await expect(page.getByTestId('deposit-error')).toContainText('peut-être enregistrée');

  // Fermeture puis réouverture : l'opération en suspens est imposée, pas une saisie neuve.
  await page.getByRole('button', { name: 'Reprendre plus tard' }).click();
  await page.getByTestId('quote-deposit').first().click();
  await expect(page.getByTestId('deposit-resumed')).toBeVisible();
  await expect(page.getByTestId('deposit-amount')).toBeDisabled();
  await expect(page.getByTestId('deposit-submit')).toHaveCount(0);

  // Rechargement : le bandeau permet de terminer avec la même clé.
  await page.reload();
  await page.getByTestId('pending-deposit-resume').click();
  await page.getByTestId('deposit-retry').click();
  await expect(page.getByTestId('deposit-done')).toBeVisible();
  await page.getByTestId('deposit-close').click();
  await expect(page.getByTestId('pending-deposit-banner')).toHaveCount(0);

  // Le client est resté rattaché au panier.
  await page.getByTestId('quotes-button').click();
  await expect(page.getByTestId('quote-deposit-available').first()).toContainText('20,00');
  await expect(page.getByTestId('deposit-refund')).toHaveCount(1);
});
