import { expect, test } from '@playwright/test';
import { ensureSessionOpen, login, navLink, resetStorage } from './helpers';

/**
 * Contrôle carte et chèques à la clôture : la caisse doit correspondre à la télécollecte du TPE et
 * aux chèques du tiroir, c'est-à-dire à ce que la banque encaissera.
 */

test('Z bloqué tant que le TPE et les chèques ne sont pas relevés, écart justifié et tracé', async ({
  page,
}) => {
  await resetStorage(page);
  await login(page);
  await ensureSessionOpen(page);

  // Une vente carte de 2,45 €.
  await page.getByTestId('product-search').fill('cahier');
  await page.getByTestId('product-tile').filter({ hasText: 'Cahier' }).first().click();
  await page.getByTestId('checkout-button').click();
  await page.getByTestId('pay-cb').click();
  await expect(page.getByTestId('payment-list')).toContainText('Carte bancaire');
  await page.getByTestId('validate-payment').click();
  await page.getByTestId('close-success').click();
  await expect(page.getByTestId('payment-sheet')).toBeHidden({ timeout: 8000 });

  await navLink(page, 'Caisse').click();
  const close = page.getByTestId('close-session-button');
  await expect(page.getByTestId('settlement-expected-cb')).toHaveText(/2,45/);
  await expect(page.getByTestId('settlement-expected-cheque')).toHaveText(/0,00/);

  // Rien de relevé : pas de Z.
  await expect(page.getByTestId('settlement-variance-cb')).toHaveText('TPE à saisir');
  await expect(close).toBeDisabled();
  const todo = page.getByTestId('closing-settlement-blocked');
  await expect(todo).toContainText('Total de la télécollecte du TPE à saisir');
  await expect(todo).toContainText('Total des chèques du tiroir à saisir');

  // Le TPE a encaissé 100,00 € de plus que la caisse (vente carte sans ticket).
  await page.getByTestId('settlement-declared-cb').fill('102,45');
  await page.getByTestId('settlement-declared-cheque').fill('0');
  await expect(page.getByTestId('settlement-variance-cb')).toHaveText(/Écart \+100,00/);
  await expect(page.getByTestId('settlement-variance-cheque')).toHaveText('Conforme');
  await expect(page.getByTestId('settlement-row-cb')).toContainText('n’a pas de ticket');
  await expect(todo).toContainText('Motif de l’écart à saisir');
  await expect(close).toBeDisabled();

  // Saisie invalide : toujours bloqué. Montant conforme : Z possible sans motif.
  await page.getByTestId('settlement-declared-cb').fill('abc');
  await expect(todo).toContainText('montant invalide');
  await expect(close).toBeDisabled();
  await page.getByTestId('settlement-declared-cb').fill('2,45');
  await expect(page.getByTestId('settlement-variance-cb')).toHaveText('Conforme');
  await expect(page.getByTestId('settlement-reason')).toHaveCount(0);
  await expect(todo).toHaveCount(0);
  await expect(close).toBeEnabled();

  // Écart conservé : motif obligatoire, tracé avec la clôture.
  await page.getByTestId('settlement-declared-cb').fill('102,45');
  await expect(close).toBeDisabled();
  await page.getByTestId('settlement-reason').fill('Acompte commande web réglé sur le TPE');
  await expect(close).toBeEnabled();
  await close.click();
  await expect(page.getByTestId('closing-result')).toBeVisible();
  const notes = page.getByTestId('closing-notes');
  await expect(notes).toContainText('Contrôle règlements');
  await expect(notes).toContainText(
    /Carte bancaire caisse 2,45\s€ \/ TPE 102,45\s€ \(écart 100,00\s€\)/,
  );
  await expect(notes).toContainText('Motif : Acompte commande web réglé sur le TPE');
});

test('mode tactile : relevés saisis au clavier virtuel, Z possible', async ({ page }) => {
  await resetStorage(page);
  await page.evaluate(() =>
    localStorage.setItem(
      'pos.settings.v1',
      JSON.stringify({ state: { touchMode: true, virtualKeyboard: true }, version: 0 }),
    ),
  );
  await login(page);
  await ensureSessionOpen(page);
  await navLink(page, 'Caisse').click();

  for (const method of ['cb', 'cheque']) {
    await page.getByTestId(`settlement-declared-${method}`).click();
    await page.getByTestId('vk-0').click();
    await expect(page.getByTestId(`settlement-variance-${method}`)).toHaveText('Conforme');
  }
  await page.getByTestId('vk-close').click();
  const close = page.getByTestId('close-session-button');
  await expect(close).toBeEnabled();
  await close.click();
  await expect(page.getByTestId('closing-result')).toBeVisible();
});

test('écart carte : opérations listées, moyen de paiement corrigé, Z conforme et tracé', async ({
  page,
}) => {
  await resetStorage(page);
  await login(page);
  await ensureSessionOpen(page);

  // Vente de 2,45 € réglée par carte mais enregistrée en espèces (5 € remis, 2,55 € rendus) :
  // la correction porte sur les 2,45 € nets.
  await page.getByTestId('product-search').fill('cahier');
  await page.getByTestId('product-tile').filter({ hasText: 'Cahier' }).first().click();
  await page.getByTestId('checkout-button').click();
  await page.getByTestId('pay-cash').click();
  await page.getByTestId('cash-shortcut-500').click();
  await page.getByTestId('cash-confirm').click();
  await page.getByTestId('validate-payment').click();
  await page.getByTestId('close-success').click();
  await expect(page.getByTestId('payment-sheet')).toBeHidden({ timeout: 8000 });

  await navLink(page, 'Caisse').click();
  await page.getByTestId('settlement-declared-cb').fill('2,45');
  await page.getByTestId('settlement-declared-cheque').fill('0');
  await expect(page.getByTestId('settlement-variance-cb')).toHaveText(/Écart \+2,45/);

  // L'écart ouvre le détail et désigne la vente de même montant.
  await expect(page.getByTestId('settlement-hints-cb')).toContainText('exactement le montant');
  const op = page.getByTestId('settlement-operations-cb').getByTestId('settlement-operation');
  await expect(op).toHaveCount(1);
  await op.getByTestId('settlement-operation-correct').click();
  const dialog = page.getByTestId('payment-correction-dialog');
  await expect(dialog.getByTestId('payment-correction-method-cb')).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(dialog).toContainText(/Espèces attendues dans le tiroir : -2,45/);

  // Chèque : numéro obligatoire.
  await dialog.getByTestId('payment-correction-method-cheque').click();
  await expect(dialog.getByTestId('payment-correction-submit')).toBeDisabled();
  await dialog.getByTestId('payment-correction-method-cb').click();
  await dialog.getByTestId('payment-correction-submit').click();
  await expect(dialog).toBeHidden();

  await expect(page.getByTestId('settlement-expected-cb')).toHaveText(/2,45/);
  await expect(page.getByTestId('settlement-variance-cb')).toHaveText('Conforme');
  await page.getByTestId('settlement-operations-toggle-cb').click();
  await expect(op).toContainText('Corrigé, ticket en Espèces');

  await page.getByTestId('close-session-button').click();
  await expect(page.getByTestId('closing-result')).toBeVisible();
  await expect(page.getByTestId('closing-result')).toContainText(
    'Corrections de moyen de paiement',
  );
});

test('écart carte : montant encaissé corrigé, ticket conservé, Z conforme et tracé', async ({
  page,
}) => {
  await resetStorage(page);
  await login(page);
  await ensureSessionOpen(page);

  await page.getByTestId('product-search').fill('cahier');
  await page.getByTestId('product-tile').filter({ hasText: 'Cahier' }).first().click();
  await page.getByTestId('checkout-button').click();
  await page.getByTestId('pay-cash').click();
  await page.getByTestId('cash-shortcut-500').click();
  await page.getByTestId('cash-confirm').click();
  await page.getByTestId('validate-payment').click();
  await page.getByTestId('close-success').click();
  await expect(page.getByTestId('payment-sheet')).toBeHidden({ timeout: 8000 });

  await navLink(page, 'Caisse').click();
  await page.getByTestId('settlement-declared-cb').fill('2,45');
  await page.getByTestId('settlement-declared-cheque').fill('0');
  const op = page.getByTestId('settlement-operations-cb').getByTestId('settlement-operation');
  const dialog = page.getByTestId('payment-correction-dialog');
  await op.getByTestId('settlement-operation-correct').click();
  await dialog.getByTestId('payment-correction-submit').click();
  await expect(dialog).toBeHidden();

  // Le TPE a encaissé 4,63 € pour un ticket de 2,45 € : aucune piste au montant exact.
  await page.getByTestId('settlement-declared-cb').fill('4,63');
  await expect(page.getByTestId('settlement-variance-cb')).toHaveText(/Écart \+2,18/);
  await expect(page.getByTestId('settlement-compare-cb')).toBeVisible();
  await op.getByTestId('settlement-operation-correct').click();
  await dialog.getByTestId('payment-correction-mode-amount').click();
  const amount = dialog.getByTestId('payment-correction-amount');
  await amount.fill('2,45');
  await expect(dialog.getByTestId('payment-correction-submit')).toBeDisabled();
  await amount.fill('4,63');
  await dialog.getByTestId('payment-correction-submit').click();
  await expect(dialog).toBeHidden();

  await expect(page.getByTestId('settlement-expected-cb')).toHaveText(/4,63/);
  await expect(page.getByTestId('settlement-variance-cb')).toHaveText('Conforme');
  await page.getByTestId('settlement-operations-toggle-cb').click();
  await expect(op.getByTestId('settlement-operation-amount-corrected')).toContainText(
    /ticket 2,45/,
  );

  await page.getByTestId('close-session-button').click();
  const result = page.getByTestId('closing-result');
  await expect(result).toContainText('Corrections de montant encaissé');
  await expect(result).toContainText('Corrections de moyen de paiement');
});

test('vente carte oubliée : ticket créé depuis le contrôle, sans relancer le TPE', async ({
  page,
}) => {
  await resetStorage(page);
  await login(page);
  await ensureSessionOpen(page);

  await navLink(page, 'Caisse').click();
  await page.getByTestId('settlement-declared-cb').fill('12,00');
  await page.getByTestId('settlement-declared-cheque').fill('0');
  await expect(page.getByTestId('settlement-variance-cb')).toHaveText(/Écart \+12,00/);

  await page.getByTestId('settlement-add-cb').click();
  const dialog = page.getByTestId('settlement-addition-dialog');
  await dialog.getByTestId('settlement-addition-nature-vente_sans_ticket').click();
  await dialog.getByTestId('settlement-addition-amount').fill('12,00');
  await dialog.getByTestId('settlement-addition-label').fill('Papeterie diverse');
  await dialog.getByTestId('settlement-addition-reason').fill('Vente encaissée sans ticket');
  await dialog.getByTestId('settlement-addition-submit').click();
  await expect(dialog).toBeHidden();

  await expect(page.getByTestId('settlement-expected-cb')).toHaveText(/12,00/);
  await expect(page.getByTestId('settlement-variance-cb')).toHaveText('Conforme');

  await navLink(page, 'Historique').click();
  await expect(page.getByTestId('history-row').first()).toContainText('12,00');
});

test('chèque hors vente : ajout, annulation, nouvel ajout, détail au Z', async ({ page }) => {
  await resetStorage(page);
  await login(page);
  await ensureSessionOpen(page);

  await navLink(page, 'Caisse').click();
  await page.getByTestId('settlement-declared-cb').fill('0');
  await page.getByTestId('settlement-declared-cheque').fill('30,00');

  const dialog = page.getByTestId('settlement-addition-dialog');
  const add = async (amount: string) => {
    await page.getByTestId('settlement-add-cheque').click();
    await dialog.getByTestId('settlement-addition-nature-hors_vente').click();
    await dialog.getByTestId('settlement-addition-amount').fill(amount);
    await dialog.getByTestId('settlement-addition-reason').fill('Règlement d’une facture');
    await expect(dialog.getByTestId('settlement-addition-submit')).toBeDisabled();
    await dialog.getByTestId('settlement-addition-reference').fill('0012345');
    await dialog.getByTestId('settlement-addition-submit').click();
    await expect(dialog).toBeHidden();
  };
  await add('25,00');
  await expect(page.getByTestId('settlement-variance-cheque')).toHaveText(/Écart \+5,00/);

  await page.getByTestId('settlement-addition-cancel').first().click();
  const cancel = page.getByTestId('settlement-addition-cancel-dialog');
  await cancel.getByTestId('settlement-addition-cancel-reason').fill('Montant mal saisi');
  await cancel.getByTestId('settlement-addition-cancel-submit').click();
  await expect(cancel).toBeHidden();
  await expect(page.getByTestId('settlement-expected-cheque')).toHaveText(/0,00/);

  await add('30,00');
  await expect(page.getByTestId('settlement-variance-cheque')).toHaveText('Conforme');

  await page.getByTestId('close-session-button').click();
  const result = page.getByTestId('closing-result');
  await expect(result).toContainText('Carte et chèques sans ticket');
  await expect(result).toContainText('30,00');
});
