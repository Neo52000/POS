// Corps des enregistrements Fiskaly SIGN FR. Module PUR et déterministe : le même ticket donne
// toujours le même corps, sinon Fiskaly refuse la reprise d'une demande (422).
import { FiskalyError, type TransactionForSigning } from './types.ts';

export interface FiskalyVatRate {
  code: string;
  percentage: string;
  historic?: boolean;
}

type Line = TransactionForSigning['lines'][number];
type Payment = TransactionForSigning['payments'][number];

/** Motif Fiskaly des numéros de carte et de bon. */
const CARD_OR_VOUCHER = /^[*0-9]{4,19}$/;
const OTHER_NAMES: Record<string, string> = {
  cb: 'Carte bancaire',
  cheque: 'Chèque',
  transfer: 'Virement',
  gift_ucia: 'Chèque cadeau UCIA',
  deposit: 'Acompte',
};

export function cents(n: number): string {
  const sign = n < 0 ? '-' : '';
  const abs = Math.abs(n);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

/** RFC 3339 à la seconde, 25 caractères exigés : `2026-12-30T10:00:00+00:00`. */
function timestamp(iso: string): string {
  return `${new Date(iso).toISOString().slice(0, 19)}+00:00`;
}

/** Nombre décimal sans zéro inutile, huit décimales au plus. */
function decimal(n: number): string {
  return n.toFixed(8).replace(/\.?0+$/, '');
}

function vat(rate: string | number, amounts: { ht: number; vat: number; ttc: number }, rates: FiskalyVatRate[]) {
  const percentage = Number(rate);
  // 0 % : l'exemple officiel d'une opération sans TVA emploie NOT_SUBJECT. À valider avec Fiskaly
  // avant de vendre un article à 0 %.
  if (percentage === 0) return { exempt: true as const, code: 'NOT_SUBJECT' };
  const same = rates.filter((r) => Number(r.percentage) === percentage);
  const found = same.find((r) => !r.historic) ?? same[0];
  if (!found) throw new FiskalyError(`Taux de TVA ${percentage} % inconnu du System Fiskaly`);
  return {
    exempt: false as const,
    value: {
      type: 'VAT_RATE',
      code: found.code,
      percentage: percentage.toFixed(2),
      amount: cents(Math.abs(amounts.vat)),
      exclusive: cents(Math.abs(amounts.ht)),
      inclusive: cents(Math.abs(amounts.ttc)),
    },
  };
}

function entry(l: Line, kind: TransactionForSigning['kind'], rates: FiskalyVatRate[]) {
  const v = vat(l.vat_rate, { ht: l.line_ht_cents, vat: l.line_vat_cents, ttc: l.line_ttc_cents }, rates);
  const factor = 1 + Number(l.vat_rate) / 100;
  const qty = Math.abs(l.qty);
  const ht = Math.abs(l.line_ht_cents);
  // Remise HT : base - remise = HT de la ligne, au centime.
  const discount = l.discount_percent > 0
    ? Math.max(0, Math.round((qty * l.unit_price_ttc_cents - Math.abs(l.line_ttc_cents)) / factor))
    : 0;
  const text = l.label.slice(0, 256);
  return {
    type: kind === 'refund' ? 'RETURN' : 'SALE',
    data: {
      type: 'ITEM',
      text,
      unit: {
        quantity: decimal(qty),
        price: {
          inclusive: cents(l.unit_price_ttc_cents),
          exclusive: decimal(l.unit_price_ttc_cents / 100 / factor),
        },
      },
      value: { base: cents(ht + discount), ...(discount > 0 ? { discount: cents(discount) } : {}) },
      vat: v.exempt ? { type: 'VAT_EXEMPTION', code: v.code } : v.value,
      product: { type: 'OTHER', number: (l.product_ref ?? String(l.line_no)).slice(0, 64), details: { name: text } },
    },
    details: { concept: 'GOOD', number: String(l.line_no) },
  };
}

function payment(p: Payment) {
  const details = { amount: cents(Math.abs(p.amount_cents)) };
  if (p.method === 'cash') return { type: 'CASH', details };
  const reference = p.reference?.trim();
  if (p.method === 'gift_ucia' && reference && CARD_OR_VOUCHER.test(reference)) {
    return { type: 'VOUCHER', number: reference, kind: 'SINGLE', details };
  }
  // CARD exige le numéro masqué de la carte, que le terminal ne transmet pas : OTHER, sans rien inventer.
  // Chèque et virement n'ont pas de type dédié.
  return {
    type: 'OTHER',
    name: OTHER_NAMES[p.method] ?? p.method,
    details: reference
      ? { ...details, properties: { reference_payment_method: reference.slice(0, 64) } }
      : details,
  };
}

/** Le rendu de monnaie n'est pas un encaissement : il se déduit des espèces reçues. */
function netPayments(tx: TransactionForSigning): Payment[] {
  let change = tx.change_cents;
  return tx.payments.flatMap((p) => {
    if (p.method !== 'cash' || change <= 0) return [p];
    const used = Math.min(change, p.amount_cents);
    change -= used;
    return used === p.amount_cents && tx.payments.length > 1 ? [] : [{ ...p, amount_cents: p.amount_cents - used }];
  });
}

export function ticketMetadata(tx: TransactionForSigning): Record<string, string> {
  return { pos_transaction_id: tx.id, pos_ticket: tx.ticket_code, pos_register: tx.register_code, pos_hash: tx.hash };
}

function creators(tx: TransactionForSigning) {
  return [{ type: 'PERSON', label: tx.cashier_id || tx.register_code }];
}

export function intentionBody(systemId: string, tx: TransactionForSigning) {
  return {
    content: {
      type: 'INTENTION',
      system: { id: systemId },
      operation: { type: 'TRANSACTION', details: { creators: creators(tx) } },
    },
    metadata: ticketMetadata(tx),
  };
}

export function transactionBody(intentionId: string, tx: TransactionForSigning, rates: FiskalyVatRate[]) {
  const receipt = {
    type: 'RECEIPT',
    document: { number: tx.ticket_code, issued_at: timestamp(tx.business_at) },
    entries: tx.lines.map((l) => entry(l, tx.kind, rates)),
    breakdown: tx.vat_breakdown.map((b) => {
      const v = vat(b.rate, { ht: b.base_ht_cents, vat: b.vat_cents, ttc: b.ttc_cents }, rates);
      return v.exempt
        ? { type: 'VAT_EXEMPTION', code: v.code, exclusive: cents(Math.abs(b.base_ht_cents)) }
        : v.value;
    }),
    totals: {
      vat: {
        amount: cents(Math.abs(tx.total_vat_cents)),
        exclusive: cents(Math.abs(tx.total_ht_cents)),
        inclusive: cents(Math.abs(tx.total_ttc_cents)),
      },
    },
    payments: netPayments(tx).map(payment),
  };
  const details = { creators: creators(tx) };
  let operation: Record<string, unknown> = { ...receipt, details };
  if (tx.kind === 'refund') {
    if (!tx.original) throw new FiskalyError(`Remboursement ${tx.ticket_code} sans reçu d'origine`);
    operation = {
      type: 'CORRECTION',
      record: { id: tx.original.record_id },
      reason: (tx.refund_reason?.trim() || 'Remboursement').slice(0, 128),
      data: {
        ...receipt,
        details: {
          ...details,
          training: false,
          properties: { reference_document_number: tx.original.ticket_code },
        },
      },
    };
  }
  return {
    content: { type: 'TRANSACTION', record: { id: intentionId }, operation },
    metadata: ticketMetadata(tx),
  };
}
