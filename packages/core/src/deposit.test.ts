import { describe, expect, it } from 'vitest';
import {
  allocateDeposits,
  buildDepositReceipt,
  depositReportRows,
  sessionDepositFigures,
  suggestedDepositCents,
} from './deposit.js';
import type { DepositBalance } from './deposit.js';
import { buildDepositReceiptHtml, buildInvoiceHtml } from './invoice.js';
import type { InvoiceTicket } from './invoice.js';
import { buildReport } from './report.js';
import { formatEurCents as eur } from './money.js';
import { validateCheckoutPayload } from './types.js';

const header = {
  company_name: 'Ma Papeterie',
  address_lines: ['10 rue Toupot de Béveaux', '52000 Chaumont'],
  siret: '123',
  vat_number: 'FR1',
};

const dep = (over: Partial<DepositBalance>): DepositBalance => ({
  id: 'd',
  deposit_code: 'ACP-C1-000001',
  created_at: '2026-12-12T10:00:00.000Z',
  customer_account_id: 'c',
  quote_id: null,
  quote_number: null,
  method: 'cb',
  amount_cents: 9900,
  applied_cents: 0,
  refunded_cents: 0,
  available_cents: 9900,
  ...over,
});

describe('acomptes', () => {
  it('suggestedDepositCents : 30 % arrondi à l’euro supérieur, borné au total', () => {
    expect(suggestedDepositCents(24900)).toBe(7500);
    expect(suggestedDepositCents(250)).toBe(100);
    expect(suggestedDepositCents(50)).toBe(50);
    expect(suggestedDepositCents(0)).toBe(0);
  });

  it('allocateDeposits : devis d’abord, plus ancien d’abord, jamais au-delà du total', () => {
    const list = [
      dep({
        deposit_code: 'ACP-C1-000002',
        created_at: '2026-12-01T00:00:00.000Z',
        available_cents: 5000,
      }),
      dep({ deposit_code: 'ACP-C1-000003', quote_id: 'q', available_cents: 9900 }),
      dep({ deposit_code: 'ACP-C1-000004', available_cents: 0 }),
    ];
    expect(allocateDeposits(list, 24900, 'q')).toEqual([
      { deposit_code: 'ACP-C1-000003', amount_cents: 9900 },
      { deposit_code: 'ACP-C1-000002', amount_cents: 5000 },
    ]);
    expect(allocateDeposits(list, 10000, 'q')).toEqual([
      { deposit_code: 'ACP-C1-000003', amount_cents: 9900 },
      { deposit_code: 'ACP-C1-000002', amount_cents: 100 },
    ]);
    expect(allocateDeposits(list, 0, 'q')).toEqual([]);
  });

  it('validateCheckoutPayload : moyen deposit accepté avec référence, refusé sans', () => {
    const base = {
      client_txn_id: '11111111-1111-4111-8111-111111111111',
      register_id: '22222222-2222-4222-8222-222222222222',
      session_id: '33333333-3333-4333-8333-333333333333',
      kind: 'sale',
      business_at: '2026-12-12T10:00:00.000Z',
      lines: [{ line_no: 1, label: 'A', qty: 1, unit_price_ttc_cents: 24900, vat_rate: '20.00' }],
      change_cents: 0,
      offline_queued: false,
      invoice_requested: false,
      totals: { total_ht_cents: 20750, total_vat_cents: 4150, total_ttc_cents: 24900 },
      app_version: '0.6.0',
    };
    const ok = validateCheckoutPayload({
      ...base,
      payments: [
        { method: 'deposit', amount_cents: 9900, reference: 'ACP-C1-000001' },
        { method: 'cb', amount_cents: 15000 },
      ],
    });
    expect(ok.ok).toBe(true);
    const ko = validateCheckoutPayload({
      ...base,
      payments: [{ method: 'deposit', amount_cents: 24900 }],
    });
    expect(ko.ok).toBe(false);
  });

  it('facture du solde : total TTC, acompte déduit, net réglé ce jour', () => {
    const ticket: InvoiceTicket = {
      register_code: 'C1',
      ticket_code: 'T-2026-000100',
      kind: 'sale',
      business_at: '2026-12-20T10:00:00Z',
      cashier_name: 'Élie',
      header,
      lines: [
        {
          label: 'Fauteuil',
          qty: 1,
          discount_percent: 0,
          line_ttc_cents: 24900,
          vat_rate: '20.00',
        },
      ],
      vat_breakdown: [{ rate: '20.00', base_ht_cents: 20750, vat_cents: 4150, ttc_cents: 24900 }],
      total_ht_cents: 20750,
      total_vat_cents: 4150,
      total_ttc_cents: 24900,
      payments: [
        { method: 'deposit', label: 'Acompte', amount_cents: 9900, reference: 'ACP-C1-000001' },
        { method: 'cb', label: 'Carte bancaire', amount_cents: 15000 },
      ],
      compliance: {},
    };
    const html = buildInvoiceHtml(ticket, null);
    expect(html).toContain('249,00 €');
    expect(html).toContain('Acompte versé ACP-C1-000001');
    expect(html).toContain('-99,00 €');
    expect(html).toContain('Net réglé ce jour');
    expect(html).toContain('150,00 €');
    expect(html).toContain('(déjà encaissé)');
    // Sans acompte : aucune ligne de déduction.
    expect(
      buildInvoiceHtml(
        { ...ticket, payments: [{ label: 'Carte bancaire', amount_cents: 24900 }] },
        null,
      ),
    ).not.toContain('Net réglé ce jour');
  });

  it('facture d’acompte A4 et reçu thermique', () => {
    const html = buildDepositReceiptHtml(
      {
        deposit_code: 'ACP-C1-000001',
        kind: 'deposit',
        created_at: '2026-12-12T10:00:00Z',
        amount_cents: 9900,
        method_label: 'Carte bancaire',
        quote_number: 'DEV-2026-0070',
        quote_total_ttc_cents: 24900,
        register_code: 'C1',
        header,
      },
      { name: 'ACME', address_lines: [] },
    );
    expect(html).toContain('Facture d&#39;acompte n° ACP-C1-000001');
    expect(html).toContain('sur devis DEV-2026-0070');
    expect(html).toContain('99,00 €');
    expect(html).toContain('non soumis à la TVA');

    const receipt = buildDepositReceipt(
      {
        deposit_code: 'ACP-C1-000001',
        kind: 'deposit',
        created_at: '2026-12-12T10:00:00Z',
        amount_cents: 9900,
        method: 'cb',
        quote_number: 'DEV-2026-0070',
        available_cents: 9900,
      },
      { register_code: 'C1', header, app_version: '0.6.0' },
    );
    expect(receipt.title).toBe("REÇU D'ACOMPTE");
    const rows = receipt.sections.flatMap((s) => s.rows);
    expect(rows).toContainEqual({ label: 'Acompte versé', value: eur(9900), bold: true });
    expect(rows).toContainEqual({ label: 'Devis', value: 'DEV-2026-0070' });
  });

  it('rapport X : section Acomptes hors CA, acomptes espèces dans le tiroir', () => {
    const deposits = sessionDepositFigures(
      [
        { kind: 'deposit', method: 'cb', amount_cents: 9900 },
        { kind: 'deposit', method: 'cash', amount_cents: 2000 },
        { kind: 'refund', method: 'cash', amount_cents: 500 },
      ],
      9900,
    );
    expect(deposits.cash_in_cents).toBe(2000);
    expect(deposits.cash_out_cents).toBe(500);
    const rows = depositReportRows(deposits);
    expect(rows).toContainEqual({ label: 'Versés Carte bancaire (1)', value: eur(9900) });
    expect(rows).toContainEqual({ label: 'Encaissé net (hors CA)', value: eur(11400), bold: true });

    const report = buildReport(
      {
        txn_count: 1,
        first_ticket_number: 1,
        last_ticket_number: 1,
        total_ht_cents: 20750,
        total_vat_cents: 4150,
        total_ttc_cents: 24900,
        refunds_ttc_cents: 0,
        vat_breakdown: [],
        payments: [
          { method: 'deposit', amount_cents: 9900, count: 1 },
          { method: 'cb', amount_cents: 15000, count: 1 },
        ],
        cash: { opening_float_cents: 5000, expected_cash_cents: 6500 },
        deposits,
      },
      {
        kind: 'X',
        register_code: 'C1',
        header,
        period_start: '2026-12-12T08:00:00Z',
        period_end: null,
        printed_at: '2026-12-12T18:00:00Z',
        app_version: '0.6.0',
      },
    );
    const titles = report.sections.map((s) => s.title);
    expect(titles).toContain("Acomptes (hors chiffre d'affaires)");
    const all = report.sections.flatMap((s) => s.rows);
    expect(all).toContainEqual({ label: 'Acomptes imputés (1)', value: eur(9900) });
    expect(all).toContainEqual({ label: 'Acomptes espèces (net)', value: eur(1500) });
  });
});
