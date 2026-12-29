import type {
  CashMovementKind,
  PaymentAmountCorrectionFigure,
  PaymentCorrectionFigure,
  PaymentMethod,
  ReportFigures,
  SettlementAdditionFigure,
  SettlementAdditionRecord,
  TransactionKind,
  VatBreakdownEntry,
} from '@pos/core';

/** Palier de prix manuel (`products.pos_price_tiers`) : prix en euros. */
export interface PriceTier {
  price: number;
  title: string;
}

/** Projection `pos_search_products` / `pos_product_by_ean`. */
export interface PosProduct {
  id: string;
  name: string;
  brand: string | null;
  ean: string | null;
  image_url: string | null;
  price_ttc_cents: number;
  price_ht_cents: number;
  vat_rate: number;
  eco_tax_cents: number;
  stock_boutique: number;
  pos_price_tiers: PriceTier[] | null;
}

export interface PosRegister {
  id: string;
  code: string;
  label: string | null;
  is_active: boolean;
  /** Caisse d'essai (0.4.0) : signalée sur les rapports. */
  is_test?: boolean;
}

export type SessionStatus = 'open' | 'closed';

export interface PosSession {
  id: string;
  register_id: string;
  session_number: number;
  opened_by: string | null;
  opened_at: string;
  opening_float_cents: number;
  closed_by: string | null;
  closed_at: string | null;
  counted_cash_cents: number | null;
  expected_cash_cents: number | null;
  variance_cents: number | null;
  closing_id: string | null;
  notes: string | null;
  status: SessionStatus;
}

export type SignatureStatus = 'pending_signature' | 'signed' | 'failed' | 'mock';

export interface CustomerSnapshot {
  display_name?: string;
  company_name?: string;
  siret?: string;
  vat_number?: string;
}

export interface PosTransaction {
  id: string;
  client_txn_id: string;
  register_id: string;
  session_id: string;
  ticket_number: number | null;
  kind: TransactionKind;
  refund_of_transaction_id: string | null;
  refund_reason: string | null;
  business_at: string;
  business_date: string;
  received_at: string;
  cashier_id: string | null;
  customer_account_id: string | null;
  customer_snapshot: CustomerSnapshot | null;
  quote_id: string | null;
  invoice_requested: boolean;
  total_ht_cents: number;
  total_vat_cents: number;
  total_ttc_cents: number;
  vat_breakdown: VatBreakdownEntry[];
  tendered_cents: number;
  change_cents: number;
  offline_queued: boolean;
  provisional_ref: string | null;
  prev_hash: string | null;
  hash: string;
  signature_status: SignatureStatus;
  fiskaly_signature?: string | null;
  app_version: string | null;
}

export interface PosTransactionLine {
  id: string;
  transaction_id: string;
  line_no: number;
  product_id: string | null;
  ean: string | null;
  sku: string | null;
  label: string;
  qty: number;
  unit_price_ttc_cents: number;
  unit_price_ht_cents: number;
  vat_rate: number | string;
  discount_percent: number;
  discount_reason: string | null;
  line_ttc_cents: number;
  line_ht_cents: number;
  line_vat_cents: number;
  eco_tax_cents: number;
  pricing_rule_id: string | null;
  price_tier_title: string | null;
  public_price_ttc_cents: number | null;
}

export interface PosPayment {
  id: string;
  transaction_id: string;
  method: PaymentMethod;
  amount_cents: number;
  reference: string | null;
  tpe_response: unknown;
  manual_fallback: boolean;
  created_at: string;
}

/** Réglages `pos_settings` (clé → valeur) tels que renvoyés par `pos_transaction_full`. */
export interface PosSettingsMap {
  legal?: {
    company_name?: string;
    address_lines?: string[];
    siret?: string;
    vat_number?: string;
    phone?: string;
  };
  /** `['…']` ou `{ lines: ['…'] }` (forme stockée dans `pos_settings`). */
  ticket_footer?: string[] | { lines?: string[] };
  software?: { version?: string };
  [key: string]: unknown;
}

/** Résultat de `pos_transaction_full`. */
export interface TransactionFull {
  transaction: PosTransaction;
  lines: PosTransactionLine[];
  payments: PosPayment[];
  register: PosRegister | null;
  settings: PosSettingsMap | null;
  cashier_name: string | null;
  refund_of: { id: string; ticket_number: number | null; business_at: string } | null;
  quote_number: string | null;
}

export interface PosClosing {
  id: string;
  register_id: string;
  closing_number: number;
  period_type: 'daily' | 'monthly' | 'annual';
  period_start: string;
  period_end: string;
  session_id: string | null;
  txn_count: number;
  first_ticket_number: number | null;
  last_ticket_number: number | null;
  total_ht_cents: number;
  total_vat_cents: number;
  total_ttc_cents: number;
  vat_breakdown: VatBreakdownEntry[];
  payments_breakdown: unknown;
  refunds_ttc_cents: number;
  grand_total_perpetual_cents: number;
  hash: string | null;
  created_at: string;
  /** Z1 (0.4.0) : trous de numérotation hors ligne non résolus à la clôture. */
  offline_gaps?: OfflineGapsSummary | null;
}

export interface OfflineGapsSummary {
  count: number;
  days: { business_day: string; missing: number[] }[];
  chain_breaks: number;
}

/** `pos_x_report(session)` : lecture X (SPEC §13.1). */
export interface XReportResult {
  /** Id de l'événement JET `x_report` : numéro de lecture. */
  x_number: number;
  generated_at: string;
  register_code: string;
  session: PosSession;
  figures: Omit<
    ReportFigures,
    'payment_corrections' | 'payment_amount_corrections' | 'settlement_additions'
  > & {
    /**
     * Corrections de moyen (0.8.0), de montant (0.9.0) et opérations sans ticket (0.10.0) ; absent
     * d'un serveur antérieur.
     */
    payment_corrections?: {
      cash_net_cents: number;
      items: PaymentCorrectionFigure[];
      amount_net_cents?: number;
      amounts?: PaymentAmountCorrectionFigure[];
      addition_net_cents?: number;
      additions?: SettlementAdditionFigure[];
    } | null;
  };
}

/** `pos-closing` (Z2 / Z3 à la demande, SPEC §13.2). */
export interface ClosePeriodResult {
  period_type: PosClosing['period_type'];
  period_start: string;
  period_end: string;
  closings: Array<PosClosing & { already_exists: boolean }>;
  skipped: Array<{ register_id: string; reason: string }>;
}

export interface CloseSessionResult {
  session: PosSession;
  closing: PosClosing | null;
}

/** Ligne de `pos-customer-search`. */
export interface PosCustomer {
  id: string;
  display_name: string;
  company_name: string | null;
  siret: string | null;
  vat_number: string | null;
  kind: string | null;
  customer_type: string | null;
  payment_terms_days: number | null;
  pricing_rules_count: number;
  open_quotes_count: number;
  revenue_ttc_12m: number | null;
  email: string | null;
  phone: string | null;
}

export interface CustomerQuoteItem {
  product_id: string | null;
  label: string;
  quantity: number;
  unit_price_ht: number;
  unit_price_ttc: number | null;
  discount_percent: number | null;
  vat_rate: number;
}

export interface CustomerQuote {
  id: string;
  quote_number: string;
  status: string;
  valid_until: string | null;
  total_ttc: number | null;
  items: CustomerQuoteItem[];
  /** Solde d'acomptes disponible sur ce devis (0.6.0, centimes ; absent : serveur antérieur). */
  deposits_available_cents?: number;
}

/**
 * Personne de passage (`pos-passage-contacts`) : nom + téléphone, sans dossier client.
 * Le ticket porte la fiche « Client passage » (`passage_account_id`) ; le contact voyage hors
 * périmètre fiscal (outbox `pos_transaction_passage_contacts`).
 */
export interface PassageContact {
  id: string;
  full_name: string;
  phone: string | null;
  passage_account_id: string;
  /** Commandes à encaisser (recherche uniquement). */
  open_orders_count?: number;
}

/**
 * En-tête de facture d'une personne de passage (`pos-passage-contacts`, billing_get/billing_set).
 * Hors périmètre fiscal : le ticket NF525 reste inchangé, l'ERP facture à partir de ces champs.
 */
export interface PassageBilling {
  name?: string;
  address?: string;
  postal_code?: string;
  city?: string;
  siret?: string;
  vat_number?: string;
  email?: string;
}

/** Commande non réglée (`pos-customer-orders`) transférable dans le panier. */
export interface CustomerOrder {
  id: string;
  order_number: string;
  status: string;
  origin: string | null;
  financial_status: string | null;
  created_at: string;
  /** Frais de port TTC (TVA 20 %), 0 si aucun. */
  shipping_ttc: number | null;
  total_ttc: number | null;
  items: CustomerQuoteItem[];
}

/** Ligne restant à encaisser d'une commande ou d'un BL (`pos-customer-orders`, `documents`). */
export interface OpenDocumentItem extends CustomerQuoteItem {
  sales_order_line_id: string;
  /** Ligne de BL ; `null` pour la partie non livrée d'une commande. */
  delivery_note_line_id: string | null;
}

/** Commande ma-papeterie : partie non livrée et non réglée. */
export interface OpenOrderDocument {
  id: string;
  order_number: string;
  origin: string | null;
  created_at: string;
  /** Frais de port TTC (TVA 20 %), 0 si aucun. */
  shipping_ttc: number | null;
  open_ttc: number | null;
  items: OpenDocumentItem[];
}

/** Bon de livraison : lignes livrées non réglées. */
export interface OpenDeliveryNoteDocument {
  id: string;
  delivery_note_number: string;
  order_id: string;
  order_number: string;
  created_at: string;
  open_ttc: number | null;
  items: OpenDocumentItem[];
}

export interface CustomerOpenDocuments {
  orders: OpenOrderDocument[];
  delivery_notes: OpenDeliveryNoteDocument[];
  /**
   * Lot préparé au back-office (fiche client) : documents à encaisser ensemble, sur un seul
   * ticket. `null` / absent si aucun lot complet (ou fonction serveur antérieure).
   */
  prepared_group?: PreparedDocumentGroup | null;
}

/**
 * Client pro ou personne de passage ayant des commandes / BL à encaisser
 * (`pos-customer-orders`, `search`) : entrée de la reprise directe en caisse.
 */
export interface OpenDocumentsOwner {
  owner_kind: 'account' | 'passage';
  account_id: string;
  passage_contact_id: string | null;
  display_name: string;
  phone: string | null;
  /** Fiche complète du compte pro (null pour une personne de passage). */
  customer: PosCustomer | null;
  orders_count: number;
  delivery_notes_count: number;
  /** Reste à encaisser TTC, en euros. */
  open_ttc: number;
  order_numbers: string[];
  last_document_at: string;
}

/** Lot de commandes / BL préparé au back-office (`pos_order_groups`, ma-papeterie). */
export interface PreparedDocumentGroup {
  id: string;
  /** Facture demandée : la case « facture » est pré-cochée à l'encaissement. */
  invoice_requested: boolean;
  order_ids: string[];
  delivery_note_ids: string[];
  created_at: string;
}

/** Ligne de `pos_resolve_cart_prices`. */
export interface ResolvedPrice {
  product_id: string;
  qty: number;
  unit_price_ht_cents: number;
  unit_price_ttc_cents: number;
  vat_rate: number;
  rule_id: string | null;
  rule_scope: string | null;
  rule_mode: 'net_price' | 'percent' | null;
  rule_value: number | null;
  public_price_ht_cents: number;
}

export type PosEventType =
  | 'login'
  | 'logout'
  | 'drawer_opened'
  | 'reprint'
  | 'line_deleted'
  | 'sale_abandoned'
  | 'manual_cb_fallback'
  | 'price_override'
  | 'line_discount'
  | 'global_discount'
  | 'qty_decreased'
  | 'sale_parked'
  | 'sale_recalled'
  | 'checkout_draft_abandoned'
  | 'refund'
  | 'offline_enter'
  | 'offline_exit'
  | 'offline_replay_failed'
  | 'offline_sale_abandoned'
  | 'deposit_abandoned'
  | 'training_mode_start'
  | 'training_mode_end'
  | 'training_sale'
  | 'receipt_delivery';

/** `pos_client_settings()` (lot 4). */
export interface PosClientSettings {
  offline_max_txns: number;
  offline_max_hours: number;
  clock_tolerance: { online_minutes: number; offline_hours: number; future_minutes: number };
  server_now: string;
}

/** Ligne de `pos_catalog_page` (catalogue ma-papeterie, synchro hors ligne). */
export interface CatalogPageRow extends PosProduct {
  updated_at: string;
  pos_visible: boolean;
}

/** Ligne de `pos_archives` (lot 5). */
export interface PosArchive {
  id: string;
  register_id: string;
  period_start: string;
  period_end: string;
  storage_path: string;
  manifest_sha256: string;
  hash: string;
  created_at: string;
}

/** Réponse `pos-export-archive`. */
export interface ExportArchiveResult {
  archives: Array<{
    register_code: string;
    period_start: string;
    period_end: string;
    storage_path: string;
    manifest_sha256: string;
    hash: string;
    already_exists: boolean;
    counts: { transactions: number; events: number; closings: number };
  }>;
}

/** Entrée `pos-stock-adjust` (lot 6). */
export interface StockAdjustItem {
  product_id: string;
  counted: number;
  idempotency_key: string;
  label?: string;
}

export interface StockAdjustInput {
  items: StockAdjustItem[];
  reason: string;
  register_id?: string;
}

export interface StockAdjustLineResult {
  product_id: string;
  applied: boolean;
  already_applied: boolean;
  stock_before: number;
  stock_after: number;
  delta: number;
  error?: string;
}

export interface StockAdjustResult {
  results: StockAdjustLineResult[];
}

/**
 * Jour de ventes de l'ancienne caisse Shopify POS (`pos-shopify-history`) — HORS FISCAL,
 * consultation seule. Même périmètre que le canal `pos` du dashboard /admin.
 */
export interface ShopifyPosDay {
  date: string;
  orders: number;
  total_ttc_cents: number;
  total_tax_cents: number;
}

export interface ShopifyPosLine {
  title: string | null;
  sku: string | null;
  qty: number;
  /** Prix unitaire TTC, en centimes. */
  price_cents: number;
  discount_cents: number;
}

/** Commande Shopify POS d'un jour (`pos-shopify-history`, `{date}`). */
export interface ShopifyPosOrder {
  id: string;
  name: string;
  created_at: string;
  financial_status: string | null;
  total_ttc_cents: number;
  total_tax_cents: number;
  total_discount_cents: number;
  payment_methods: string[];
  customer_name: string | null;
  lines: ShopifyPosLine[];
}

/** Mouvement d'espèces hors vente (`pos_cash_movements`, 0.5.0) : immuable, tracé au JET. */
export interface PosCashMovement {
  id: string;
  register_id: string;
  session_id: string;
  kind: CashMovementKind;
  /** Toujours > 0 ; le sens découle du type (cash_in = entrée). */
  amount_cents: number;
  reason: string;
  reference: string | null;
  client_movement_id: string;
  created_by: string | null;
  created_at: string;
}

/** `pos_record_cash_movement`. */
export interface RecordCashMovementResult {
  movement: PosCashMovement;
  idempotent_replay: boolean;
}

/** Correction du moyen de paiement d'un ticket (`pos_payment_corrections`, 0.8.0) : immuable, tracée au JET. */
export interface PosPaymentCorrection {
  id: string;
  /** Ordre d'écriture : la dernière correction d'un paiement est en vigueur. */
  seq: number;
  register_id: string;
  session_id: string;
  transaction_id: string;
  payment_id: string;
  ticket_number: number | null;
  from_method: string;
  to_method: string;
  /** Signé, net du rendu de monnaie. */
  amount_cents: number;
  reason: string;
  reference: string | null;
  client_correction_id: string;
  created_by: string | null;
  created_at: string;
}

/** `pos_correct_payment_method`. */
export interface CorrectPaymentMethodResult {
  correction: PosPaymentCorrection;
  idempotent_replay: boolean;
}

/**
 * Montant réellement encaissé, différent du ticket (`pos_payment_amount_corrections`, 0.9.0) :
 * immuable, tracé au JET, sans effet sur le ticket ni le chiffre d'affaires.
 */
export interface PosPaymentAmountCorrection {
  id: string;
  /** Ordre d'écriture : la dernière correction d'un paiement est en vigueur. */
  seq: number;
  register_id: string;
  session_id: string;
  transaction_id: string;
  payment_id: string;
  ticket_number: number | null;
  method: string;
  /** Signés (négatifs sur un remboursement). */
  from_amount_cents: number;
  to_amount_cents: number;
  reason: string;
  client_correction_id: string;
  created_by: string | null;
  created_at: string;
}

/** `pos_correct_payment_amount`. */
export interface CorrectPaymentAmountResult {
  correction: PosPaymentAmountCorrection;
  idempotent_replay: boolean;
}

/**
 * Carte ou chèque ajouté au contrôle de clôture (`pos_settlement_additions`, 0.10.0) : aucun ticket,
 * hors chiffre d'affaires, append-only. Une annulation est une ligne inverse liée.
 */
export interface PosSettlementAddition extends SettlementAdditionRecord {
  register_id: string;
  session_id: string;
  reference: string | null;
  cancels_addition_id: string | null;
  client_addition_id: string;
  created_by: string | null;
}

/** `pos_add_settlement_operation`, `pos_cancel_settlement_addition`. */
export interface SettlementAdditionResult {
  addition: PosSettlementAddition;
  idempotent_replay: boolean;
}

/** Acompte (`pos_deposits`, 0.6.0) : hors chiffre d'affaires, immuable, tracé au JET. */
export interface PosDeposit {
  id: string;
  register_id: string;
  session_id: string;
  deposit_number: number;
  /** `ACP-<caisse>-<nnnnnn>` : référence du moyen de paiement `deposit` à l'imputation. */
  deposit_code: string;
  kind: 'deposit' | 'refund';
  refund_of_deposit_id: string | null;
  customer_account_id: string;
  customer_snapshot: CustomerSnapshot | null;
  quote_id: string | null;
  quote_number: string | null;
  amount_cents: number;
  method: 'cb' | 'cash' | 'cheque' | 'transfer';
  reference: string | null;
  manual_fallback: boolean;
  reason: string | null;
  client_deposit_id: string;
  created_by: string | null;
  created_at: string;
}

/** `pos-deposit` record / refund. */
export interface RecordDepositResult {
  deposit: PosDeposit;
  /** Solde disponible de l'acompte (d'origine pour un remboursement) après l'opération. */
  available_cents: number;
  idempotent_replay: boolean;
}

export interface RecordDepositInput {
  client_deposit_id: string;
  session_id: string;
  customer_account_id: string;
  passage_contact_name?: string;
  quote_id?: string | null;
  quote_number?: string | null;
  amount_cents: number;
  method: 'cb' | 'cash' | 'cheque' | 'transfer';
  reference?: string | null;
  tpe_response?: unknown;
  manual_fallback?: boolean;
}

export interface RefundDepositInput {
  client_deposit_id: string;
  session_id: string;
  deposit_id: string;
  amount_cents: number;
  reason: string;
  method: 'cb' | 'cash' | 'cheque' | 'transfer';
  reference?: string | null;
  tpe_response?: unknown;
  manual_fallback?: boolean;
}

/** Tickets non signés d'une caisse (`pos_signature_backlog`, admin, 0.10.0). */
export interface SignatureBacklogRow {
  register_id: string;
  register_code: string;
  fiskaly_env: string;
  pending_count: number;
  failed_count: number;
  oldest_at: string | null;
  last_error: string | null;
}
