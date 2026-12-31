// =============================================================================
// Contrat Fiskaly SIGN FR, version 2026-06-01, d'après la spécification OpenAPI officielle
// (https://workspace.fiskaly.com, « fiskaly.uapi.sign-fr »). Jamais essayé avec un vrai compte.
//
//   - Bases : https://test.api.fiskaly.com et https://live.api.fiskaly.com.
//   - Jeton : POST /tokens (clé d'API de l'organisation UNIT).
//   - Une caisse = un System `FISCAL_DEVICE` rattaché à une Location, COMMISSIONED avant tout Record.
//   - Un ticket = deux POST /records : INTENTION, puis TRANSACTION (RECEIPT ou CORRECTION).
//   - Aucun PUT : la reprise sans doublon repose sur `X-Idempotency-Key`, valable 24 h.
//   - Les clôtures sont des Records `CLOSING::*` produits par Fiskaly.
//
// Le corps des tickets est construit dans `format.ts`, les appels dans `client.ts`.
// =============================================================================

export const FISKALY_API_VERSION = '2026-06-01';

export type FiskalyEnv = 'test' | 'live';

export interface FiskalyRegister {
  id: string;
  code: string;
  fiskaly_system_id: string | null;
  fiskaly_env: FiskalyEnv;
  label: string | null;
  /** Logiciel déclaré à Fiskaly (`pos_settings.software`). */
  software?: { name: string; version: string } | null;
}

/** Transaction telle que renvoyée par la RPC `pos_transaction_full` (sous-ensemble utile). */
export interface TransactionForSigning {
  id: string;
  ticket_number: number;
  ticket_code: string;
  kind: 'sale' | 'refund';
  /** Identifiant du caissier (UUID, aucune donnée nominative). */
  cashier_id: string;
  /** Rendu de monnaie, à déduire des espèces reçues. */
  change_cents: number;
  /** Remboursement : motif et reçu d'origine déjà signé. */
  refund_reason: string | null;
  original: { record_id: string; ticket_code: string } | null;
  business_at: string;
  register_code: string;
  hash: string;
  prev_hash: string | null;
  total_ht_cents: number;
  total_vat_cents: number;
  total_ttc_cents: number;
  vat_breakdown: Array<{ rate: string; base_ht_cents: number; vat_cents: number; ttc_cents: number }>;
  lines: Array<{
    line_no: number;
    /** Référence du produit (SKU, sinon EAN). */
    product_ref: string | null;
    label: string;
    qty: number;
    unit_price_ttc_cents: number;
    vat_rate: string | number;
    discount_percent: number;
    line_ttc_cents: number;
    line_ht_cents: number;
    line_vat_cents: number;
  }>;
  payments: Array<{ method: string; amount_cents: number; reference: string | null }>;
  customer_snapshot: Record<string, unknown> | null;
}

export interface FiskalySignature {
  record_id: string;
  signature: string;
  signed_at: string;
  raw: unknown;
}

export interface FiskalyClosingRef {
  closing_id: string;
  period_type: 'daily' | 'monthly' | 'annual';
  /** Moment de la signature. La spécification ne documente aucun champ de période. */
  signed_at: string | null;
  raw: unknown;
}

export interface FiskalyClient {
  readonly mode: 'mock' | 'live';
  /** Obtient/rafraîchit le JWT. */
  auth(): Promise<void>;
  /** Crée (ou met à jour) le System de la caisse et le passe en COMMISSIONED. Renvoie l'id System. */
  commissionSystem(register: FiskalyRegister): Promise<string>;
  /** Signe un ticket : INTENTION, puis TRANSACTION. */
  createTransactionRecord(systemId: string, tx: TransactionForSigning): Promise<FiskalySignature>;
  getRecord(systemId: string, recordId: string): Promise<unknown>;
  listClosings(systemId: string, from: string, to: string): Promise<FiskalyClosingRef[]>;
}

export class FiskalyError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
    public readonly body?: unknown,
  ) {
    super(message);
  }
}

/**
 * Fiskaly n'a pas pu traiter la demande, quel que soit le ticket : réseau coupé, délai dépassé,
 * accès refusé (clés), service saturé ou indisponible.
 */
export class FiskalyUnavailableError extends FiskalyError {}

/**
 * Statuts HTTP d'indisponibilité. 500 et 403 n'y sont pas : ils peuvent venir du contenu d'un
 * ticket, qui bloquerait alors sa caisse sans fin.
 */
const UNAVAILABLE_STATUS = new Set([401, 408, 429, 502, 503, 504]);

export function fiskalyHttpError(message: string, status: number, body: unknown): FiskalyError {
  return UNAVAILABLE_STATUS.has(status)
    ? new FiskalyUnavailableError(message, status, body)
    : new FiskalyError(message, status, body);
}

/** Identifiant attribué par Fiskaly (UUID), par opposition à ceux de la simulation (`mock-…`). */
export function isFiskalyId(id: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
}
