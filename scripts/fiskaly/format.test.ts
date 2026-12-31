import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { signTransaction } from '../../supabase/functions/_shared/signing.ts';
import { ENV, fakeFiskaly, type Json, SYSTEM_ID } from './fakeServer';

const ORIGINAL_ID = '01890000-0000-7000-8000-00000000cccc';
const AT = '2026-12-30T10:00:00.000Z';

const line = (l: Json) => ({
  line_no: 1,
  product_id: null,
  ean: null,
  sku: null,
  discount_percent: 0,
  ...l,
});

const SALE: Json = {
  transaction: {
    id: 'vente',
    kind: 'sale',
    ticket_number: 12,
    business_at: AT,
    hash: 'h1',
    cashier_id: '3f0e8d0a-0000-4000-8000-000000000001',
    signature_status: 'pending_signature',
    signature_attempts: 0,
    change_cents: 500,
    total_ht_cents: 2_275,
    total_vat_cents: 367,
    total_ttc_cents: 2_642,
    vat_breakdown: [
      { rate: '5.50', base_ht_cents: 600, vat_cents: 32, ttc_cents: 632 },
      { rate: '20.00', base_ht_cents: 1_675, vat_cents: 335, ttc_cents: 2_010 },
    ],
  },
  lines: [
    line({
      label: 'Cahier',
      sku: 'CAH-1',
      qty: 3,
      unit_price_ttc_cents: 745,
      vat_rate: '20.00',
      discount_percent: 10,
      line_ttc_cents: 2_010,
      line_ht_cents: 1_675,
      line_vat_cents: 335,
    }),
    line({
      line_no: 2,
      label: 'L'.repeat(300),
      ean: '9782070612758',
      qty: 1,
      unit_price_ttc_cents: 632,
      vat_rate: 5.5,
      line_ttc_cents: 632,
      line_ht_cents: 600,
      line_vat_cents: 32,
    }),
  ],
  payments: [
    { method: 'deposit', amount_cents: 200, reference: 'ACP-1' },
    { method: 'cheque', amount_cents: 300, reference: '0001234' },
    { method: 'gift_ucia', amount_cents: 142, reference: '123456' },
    { method: 'gift_ucia', amount_cents: 500, reference: 'UCIA-7' },
    { method: 'cb', amount_cents: 1_000, reference: null },
    { method: 'cash', amount_cents: 1_000, reference: null },
  ],
};

const REFUND: Json = {
  transaction: {
    ...SALE.transaction,
    id: 'retour',
    kind: 'refund',
    ticket_number: 13,
    refund_reason: 'Produit défectueux',
    refund_of_transaction_id: 'vente',
    change_cents: 0,
    total_ht_cents: -621,
    total_vat_cents: -124,
    total_ttc_cents: -745,
    vat_breakdown: [{ rate: '20.00', base_ht_cents: -621, vat_cents: -124, ttc_cents: -745 }],
  },
  lines: [
    line({
      label: 'Cahier',
      sku: 'CAH-1',
      qty: -1,
      unit_price_ttc_cents: 745,
      vat_rate: '20.00',
      line_ttc_cents: -745,
      line_ht_cents: -621,
      line_vat_cents: -124,
    }),
  ],
  payments: [{ method: 'cash', amount_cents: -745, reference: null }],
};

function run(full: Json, original?: Json) {
  const db = {
    rpc: (name: string) =>
      Promise.resolve({
        data:
          name === 'pos_transaction_full'
            ? {
                ...full,
                register: {
                  id: 'r',
                  code: 'C1',
                  fiskaly_env: 'live',
                  fiskaly_system_id: SYSTEM_ID,
                },
              }
            : null,
        error: null,
      }),
    from: () => ({
      select: () => ({
        eq: () => ({ single: () => Promise.resolve({ data: original ?? null, error: null }) }),
      }),
    }),
  };
  return signTransaction(
    db as unknown as Parameters<typeof signTransaction>[0],
    full.transaction.id,
  );
}

const origin = (o: Json = {}) => ({
  ticket_number: 12,
  business_at: AT,
  signature_status: 'signed',
  fiskaly_record_id: ORIGINAL_ID,
  ...o,
});

const posts = (server: ReturnType<typeof fakeFiskaly>) =>
  server.calls.filter((c) => c.method === 'POST' && c.path === '/records');
const sum = (rows: Json[], pick: (r: Json) => string) =>
  Math.round(rows.reduce((s, r) => s + Number(pick(r)) * 100, 0));

beforeEach(() => {
  vi.stubGlobal('Deno', { env: { get: (k: string) => ENV[k] } });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('corps envoyés à Fiskaly', () => {
  it('vente : intention puis reçu, en-têtes et identifiants', async () => {
    const server = fakeFiskaly();
    expect((await run(SALE)).status).toBe('signed');
    const [intention, receipt] = posts(server);
    expect(intention!.body.content.system).toEqual({ id: SYSTEM_ID });
    expect(receipt!.body.content.record).toEqual({ id: server.intentions()[0]!.content.id });
    const keys = [intention!, receipt!].map((c) => {
      expect(c.headers['X-Api-Version']).toBe('2026-06-01');
      return c.headers['X-Idempotency-Key'];
    });
    for (const k of keys)
      expect(k).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(new Set(keys).size).toBe(2);
  });

  it('vente : lignes, TVA et paiements', async () => {
    const server = fakeFiskaly();
    await run(SALE);
    const op = posts(server)[1]!.body.content.operation;
    expect(op.type).toBe('RECEIPT');
    expect(op.document).toEqual({
      number: 'T-2026-000012',
      issued_at: '2026-12-30T10:00:00+00:00',
    });
    expect(op.totals.vat).toEqual({ amount: '3.67', exclusive: '22.75', inclusive: '26.42' });
    expect(op.breakdown.map((b: Json) => [b.code, b.percentage])).toEqual([
      ['REDUCED_2', '5.50'],
      ['STANDARD', '20.00'],
    ]);
    const [cahier, livre] = op.entries;
    expect(cahier.data.value).toEqual({ base: '18.63', discount: '1.88' });
    expect(cahier.data.vat.exclusive).toBe('16.75');
    expect(cahier.data.product.number).toBe('CAH-1');
    expect(livre.data.product.number).toBe('9782070612758');
    expect(livre.data.text).toHaveLength(256);
    expect(op.payments.map((p: Json) => [p.type, p.name ?? p.number, p.details.amount])).toEqual([
      ['OTHER', 'Acompte', '2.00'],
      ['OTHER', 'Chèque', '3.00'],
      ['VOUCHER', '123456', '1.42'],
      ['OTHER', 'Chèque cadeau UCIA', '5.00'],
      ['OTHER', 'Carte bancaire', '10.00'],
      ['CASH', undefined, '5.00'],
    ]);
    // Rendu de monnaie déduit : les paiements égalent le total.
    expect(sum(op.payments, (p) => p.details.amount)).toBe(2_642);
  });

  it('remboursement : correction du reçu d’origine, montants positifs', async () => {
    const server = fakeFiskaly();
    expect((await run(REFUND, origin())).status).toBe('signed');
    const op = posts(server)[1]!.body.content.operation;
    expect(op).toMatchObject({
      type: 'CORRECTION',
      record: { id: ORIGINAL_ID },
      reason: 'Produit défectueux',
    });
    expect(op.data.entries[0].type).toBe('RETURN');
    expect(op.data.details.properties).toEqual({ reference_document_number: 'T-2026-000012' });
    expect(JSON.stringify(op)).not.toMatch(/"-\d/);
  });

  it.each([
    [
      'pas encore signé',
      { signature_status: 'pending_signature', fiskaly_record_id: null },
      'en attente',
    ],
    ['signé en simulation', { fiskaly_record_id: 'mock-vente' }, 'non signé par Fiskaly'],
  ])('remboursement d’un ticket %s : rien n’est envoyé', async (_, o, message) => {
    const server = fakeFiskaly();
    const out = await run(REFUND, origin(o));
    expect(out.status).toBe('pending_signature');
    expect(out.error).toContain(message);
    expect(posts(server)).toHaveLength(0);
  });

  it('taux de TVA inconnu du System : refusé avant toute intention', async () => {
    const server = fakeFiskaly();
    const [first] = SALE.lines;
    const out = await run({ ...SALE, lines: [{ ...first, vat_rate: '8.50' }] });
    expect(out.error).toContain('8.5 %');
    expect(posts(server)).toHaveLength(0);
  });
});
