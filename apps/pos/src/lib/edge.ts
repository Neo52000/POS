import type { CheckoutPayload, CheckoutResult, DepositBalance } from '@pos/core';
import { env } from '@/lib/env';
import { getAccessToken } from '@/lib/supabase';
import { ApiError, ERROR_MESSAGES, isNetworkError } from '@/lib/apiError';
import type { ApiErrorCode } from '@/lib/apiError';
import { reportNetworkFailure } from '@/lib/connectivity';

export { ApiError, describeApiError, isApiError, isNetworkError } from '@/lib/apiError';
export type { ApiErrorCode } from '@/lib/apiError';
import type { ValuationRaw } from '@/lib/inventoryReport';
import type {
  ClosePeriodResult,
  CustomerOpenDocuments,
  CustomerQuote,
  ExportArchiveResult,
  OpenDocumentsOwner,
  PassageBilling,
  PassageContact,
  PosCustomer,
  PosPayment,
  RecordDepositInput,
  RecordDepositResult,
  RefundDepositInput,
  PosTransaction,
  PosTransactionLine,
  ResolvedPrice,
  ShopifyPosDay,
  ShopifyPosOrder,
  StockAdjustInput,
  StockAdjustResult,
} from '@/types/pos';

export type PosCheckoutResult = CheckoutResult<PosTransaction, PosTransactionLine, PosPayment>;

export interface PriceLineInput {
  product_id: string;
  qty: number;
}

export type ReceiptChannel = 'email' | 'sms';

export interface SendReceiptInput {
  transaction_id: string;
  channel: ReceiptChannel;
  /** Adresse e-mail ou numéro de mobile (normalisé côté serveur). */
  to: string;
  /** E-mail seulement : `invoice` envoie la facture A4 (HTML) au lieu du ticket texte. */
  document?: 'ticket' | 'invoice';
}

export interface EdgeClient {
  checkout(payload: CheckoutPayload): Promise<PosCheckoutResult>;
  customerSearch(q: string, limit?: number): Promise<PosCustomer[]>;
  customerQuotes(accountId: string): Promise<CustomerQuote[]>;
  /**
   * Commandes (partie non livrée) et BL (lignes livrées) non réglés du client pro, ou de la
   * personne de passage si `passageContactId` (`pos-customer-orders`, `documents: true`).
   */
  customerDocuments(
    accountId: string,
    passageContactId?: string | null,
  ): Promise<CustomerOpenDocuments>;
  /**
   * Clients et personnes de passage ayant des commandes / BL à encaisser, par n° de commande ou
   * de BL, nom ou téléphone ; `q` vide = tous (`pos-customer-orders`, `search`).
   */
  openDocumentsSearch(q: string, limit?: number): Promise<OpenDocumentsOwner[]>;
  /** Personnes de passage par nom ou téléphone (`pos-passage-contacts`, action `search`). */
  passageSearch(q: string, limit?: number): Promise<PassageContact[]>;
  /** Crée (ou retrouve par téléphone) une personne de passage (`pos-passage-contacts`). */
  passageCreate(fullName: string, phone: string | null): Promise<PassageContact>;
  /** En-tête de facture d'une personne de passage (`pos-passage-contacts`, `billing_get`). */
  passageBillingGet(contactId: string): Promise<PassageBilling>;
  /**
   * Contact de passage rattaché à une vente passée et son en-tête de facture
   * (`billing_for_transaction`) : `contact_id` null si la vente n'est pas rattachée.
   */
  passageBillingForTransaction(
    transactionId: string,
  ): Promise<{ contact_id: string | null; billing: PassageBilling }>;
  /** Enregistre l'en-tête de facture (`billing_set`) ; renvoie la version validée. */
  passageBillingSet(contactId: string, billing: PassageBilling): Promise<PassageBilling>;
  /** Tarifs pro (`pos-resolve-prices`) : `{account_id, lines}` → `{prices}`. */
  resolvePrices(accountId: string, lines: PriceLineInput[]): Promise<ResolvedPrice[]>;
  /** Archive NF525 (`pos-export-archive`, admin) : défaut = mois précédent, toutes caisses. */
  exportArchive(input: {
    register_id?: string;
    period_start?: string;
  }): Promise<ExportArchiveResult>;
  /** Inventaire (`pos-stock-adjust`, admin) : ≤ 200 lignes par appel, idempotent par ligne. */
  stockAdjust(input: StockAdjustInput): Promise<StockAdjustResult>;
  /**
   * Clôture Z2 / Z3 (`pos-closing`) de la caisse : sans `period_start`, période précédente
   * (mois ou année écoulés, Europe/Paris). Idempotent (`already_exists`).
   */
  closePeriod(input: {
    register_id: string;
    period_type: 'monthly' | 'annual';
    period_start?: string;
  }): Promise<ClosePeriodResult>;
  /** Ticket dématérialisé (`pos-send-receipt`) : e-mail ou SMS via Brevo, contenu relu en base. */
  sendReceipt(input: SendReceiptInput): Promise<{ ok: true; ticket_code: string }>;
  /**
   * Données de l'inventaire valorisé au prix d'achat HT (`pos-inventory-valuation`, admin) : lot
   * compté (partagé) + stock boutique + prix d'achat ; `asOf` = date du document (AAAA-MM-JJ).
   */
  inventoryValuation(asOf: string): Promise<ValuationRaw>;
  /** Acomptes d'un client avec leur solde (`pos-deposit`, `list`, 0.6.0). */
  depositList(
    accountId: string,
    opts?: { quoteId?: string | null; openOnly?: boolean },
  ): Promise<DepositBalance[]>;
  /** Encaisse un acompte hors CA (`pos-deposit`, `record`, idempotent). */
  depositRecord(input: RecordDepositInput): Promise<RecordDepositResult>;
  /** Rembourse tout ou partie du solde non imputé d'un acompte (`pos-deposit`, `refund`). */
  depositRefund(input: RefundDepositInput): Promise<RecordDepositResult>;
  /** Jours de ventes de l'ancienne caisse Shopify POS (`pos-shopify-history`), hors fiscal. */
  shopifyPosDays(): Promise<ShopifyPosDay[]>;
  /** Commandes Shopify POS d'une date métier (`pos-shopify-history`, `{date}`), hors fiscal. */
  shopifyPosDay(date: string): Promise<ShopifyPosOrder[]>;
}

const EDGE_TIMEOUT_MS = 30_000;

/** Appel générique d'une Edge Function avec le JWT vendeur (SPEC §9). */
export async function callEdge<T>(
  name: string,
  body: unknown,
  timeoutMs = EDGE_TIMEOUT_MS,
): Promise<T> {
  const token = await getAccessToken();
  if (!token) throw new ApiError('UNAUTHORIZED', 'Non connecté', undefined, 401);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res: Response;
  let text: string;
  try {
    res = await fetch(`${env.supabaseUrl}/functions/v1/${name}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        apikey: env.supabaseAnonKey,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    // Corps lu sous le même délai : une coupure ici est aussi un résultat inconnu (NETWORK).
    text = await res.text();
  } catch (e) {
    const aborted = e instanceof DOMException && e.name === 'AbortError';
    throw new ApiError(aborted ? 'TIMEOUT' : 'NETWORK', undefined, e);
  } finally {
    clearTimeout(timer);
  }
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch (e) {
    // Succès illisible (réponse tronquée, portail captif) : résultat inconnu, à rejouer.
    if (res.ok) throw new ApiError('NETWORK', undefined, e);
  }
  if (!res.ok) {
    const err = (json as { error?: { code?: string; message?: string; details?: unknown } } | null)
      ?.error;
    const code = (err?.code ?? (res.status === 401 ? 'UNAUTHORIZED' : 'INTERNAL')) as ApiErrorCode;
    throw new ApiError(
      code in ERROR_MESSAGES ? code : 'INTERNAL',
      err?.message,
      err?.details,
      res.status,
    );
  }
  return json as T;
}

/** bigint Postgres → number (les montants arrivent parfois en chaîne). */
export function normalizeDepositBalance(d: DepositBalance): DepositBalance {
  return {
    ...d,
    amount_cents: Number(d.amount_cents),
    applied_cents: Number(d.applied_cents),
    refunded_cents: Number(d.refunded_cents),
    available_cents: Number(d.available_cents),
  };
}

function createRealEdge(): EdgeClient {
  return {
    checkout: (payload) => callEdge<PosCheckoutResult>('pos-checkout', payload),
    customerSearch: async (q, limit = 10) => {
      const r = await callEdge<{ customers: PosCustomer[] }>('pos-customer-search', { q, limit });
      return r.customers ?? [];
    },
    customerQuotes: async (account_id) => {
      const r = await callEdge<{ quotes: CustomerQuote[] }>('pos-customer-quotes', { account_id });
      return r.quotes ?? [];
    },
    customerDocuments: async (account_id, passageContactId) => {
      const r = await callEdge<{ documents?: CustomerOpenDocuments }>(
        'pos-customer-orders',
        passageContactId
          ? { passage_contact_id: passageContactId, documents: true }
          : { account_id, documents: true },
      );
      // Fonction serveur antérieure (sans `documents`) : rien de réglable à la ligne.
      if (!r.documents) {
        throw new Error('Fonctions caisse à mettre à jour (commandes et BL indisponibles)');
      }
      return r.documents;
    },
    openDocumentsSearch: async (q, limit = 20) => {
      const r = await callEdge<{ owners: OpenDocumentsOwner[] }>('pos-customer-orders', {
        search: q,
        limit,
      });
      return r.owners ?? [];
    },
    passageSearch: async (q, limit = 10) => {
      const r = await callEdge<{ contacts: PassageContact[] }>('pos-passage-contacts', {
        action: 'search',
        q,
        limit,
      });
      return r.contacts ?? [];
    },
    passageCreate: async (full_name, phone) => {
      const r = await callEdge<{ contact: PassageContact }>('pos-passage-contacts', {
        action: 'create',
        full_name,
        phone,
      });
      return r.contact;
    },
    passageBillingGet: async (contact_id) => {
      const r = await callEdge<{ billing: PassageBilling }>('pos-passage-contacts', {
        action: 'billing_get',
        contact_id,
      });
      return r.billing ?? {};
    },
    passageBillingForTransaction: async (transaction_id) => {
      const r = await callEdge<{ contact_id: string | null; billing: PassageBilling }>(
        'pos-passage-contacts',
        { action: 'billing_for_transaction', transaction_id },
      );
      return { contact_id: r.contact_id ?? null, billing: r.billing ?? {} };
    },
    passageBillingSet: async (contact_id, billing) => {
      const r = await callEdge<{ billing: PassageBilling }>('pos-passage-contacts', {
        action: 'billing_set',
        contact_id,
        billing,
      });
      return r.billing ?? {};
    },
    resolvePrices: async (account_id, lines) => {
      if (lines.length === 0) return [];
      const r = await callEdge<{ prices: ResolvedPrice[] }>('pos-resolve-prices', {
        account_id,
        lines,
      });
      return r.prices ?? [];
    },
    depositList: async (customer_account_id, opts) => {
      const r = await callEdge<{ deposits: DepositBalance[] }>('pos-deposit', {
        action: 'list',
        customer_account_id,
        quote_id: opts?.quoteId ?? null,
        open_only: opts?.openOnly ?? true,
      });
      return (r.deposits ?? []).map(normalizeDepositBalance);
    },
    depositRecord: (input) =>
      callEdge<RecordDepositResult>('pos-deposit', { action: 'record', ...input }),
    depositRefund: (input) =>
      callEdge<RecordDepositResult>('pos-deposit', { action: 'refund', ...input }),
    exportArchive: (input) => callEdge<ExportArchiveResult>('pos-export-archive', input, 120_000),
    stockAdjust: (input) => callEdge<StockAdjustResult>('pos-stock-adjust', input),
    closePeriod: (input) => callEdge<ClosePeriodResult>('pos-closing', input, 60_000),
    sendReceipt: (input) =>
      callEdge<{ ok: true; ticket_code: string }>('pos-send-receipt', input, 20_000),
    inventoryValuation: (as_of) =>
      callEdge<ValuationRaw>('pos-inventory-valuation', { as_of }, 60_000),
    shopifyPosDays: async () => {
      const r = await callEdge<{ days: ShopifyPosDay[] }>('pos-shopify-history', {});
      return (r.days ?? []).map((d) => ({
        ...d,
        orders: Number(d.orders),
        total_ttc_cents: Number(d.total_ttc_cents),
        total_tax_cents: Number(d.total_tax_cents),
      }));
    },
    shopifyPosDay: async (date) => {
      const r = await callEdge<{ orders: ShopifyPosOrder[] }>('pos-shopify-history', { date });
      return r.orders ?? [];
    },
  };
}

/** Toute erreur NETWORK/TIMEOUT d'une Edge Function fait basculer la caisse hors ligne. */
function withConnectivity(client: EdgeClient): EdgeClient {
  const wrapped = {} as Record<string, unknown>;
  for (const [name, fn] of Object.entries(client) as Array<
    [string, (...args: unknown[]) => Promise<unknown>]
  >) {
    wrapped[name] = async (...args: unknown[]) => {
      try {
        return await fn(...args);
      } catch (e) {
        if (isNetworkError(e)) reportNetworkFailure(`edge:${name}`);
        throw e;
      }
    };
  }
  return wrapped as unknown as EdgeClient;
}

async function buildEdge(): Promise<EdgeClient> {
  if (env.e2eMock) {
    const { createMockEdge } = await import('./mocks/mockEdge');
    return withConnectivity(createMockEdge());
  }
  return withConnectivity(createRealEdge());
}

export const edge: EdgeClient = await buildEdge();
