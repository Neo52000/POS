import type {
  PosArchive,
  PosCashMovement,
  PosClosing,
  PosDeposit,
  PosPaymentAmountCorrection,
  PosPaymentCorrection,
  PosSession,
  PosSettlementAddition,
  StockAdjustLineResult,
  TransactionFull,
} from '@/types/pos';

/** État partagé des mocks (persisté en localStorage pour survivre aux rechargements). */
export interface MockState {
  user: { id: string; email: string } | null;
  session: PosSession | null;
  sessionCounter: number;
  ticketCounter: number;
  transactions: TransactionFull[];
  events: Array<{ type: string; payload: unknown; at: string; client_at?: string | null }>;
  /** Archives NF525 simulées (lot 5). */
  archives: PosArchive[];
  /** Clôtures Z1 / Z2 / Z3 simulées (numérotation continue par caisse). */
  closings: PosClosing[];
  /** Stock boutique modifié par l'inventaire (product_id → stock). */
  stock: Record<string, number>;
  /** Résultats par clé d'idempotence de `pos-stock-adjust`. */
  stockKeys: Record<string, StockAdjustLineResult>;
  /** Mouvements d'espèces hors vente (0.5.0). */
  cashMovements: PosCashMovement[];
  /** Corrections de moyen de paiement (0.8.0). */
  paymentCorrections: PosPaymentCorrection[];
  /** Corrections de montant encaissé (0.9.0). */
  paymentAmountCorrections: PosPaymentAmountCorrection[];
  settlementAdditions: PosSettlementAddition[];
  /** Acomptes (0.6.0) et imputations sur ventes. */
  deposits: PosDeposit[];
  depositApplications: Array<{ deposit_id: string; transaction_id: string; amount_cents: number }>;
  depositCounter: number;
}

const KEY = 'pos.mock.state.v1';

function initial(): MockState {
  return {
    user: null,
    session: null,
    sessionCounter: 0,
    ticketCounter: 0,
    transactions: [],
    events: [],
    archives: [],
    closings: [],
    stock: {},
    stockKeys: {},
    cashMovements: [],
    paymentCorrections: [],
    paymentAmountCorrections: [],
    settlementAdditions: [],
    deposits: [],
    depositApplications: [],
    depositCounter: 0,
  };
}

let state: MockState | null = null;

export function mockState(): MockState {
  if (state) return state;
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(KEY) : null;
    state = raw ? { ...initial(), ...(JSON.parse(raw) as Partial<MockState>) } : initial();
  } catch {
    state = initial();
  }
  return state;
}

export function mockSave(): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(KEY, JSON.stringify(mockState()));
  } catch {
    // stockage indisponible
  }
}

export function mockReset(): void {
  state = initial();
  mockSave();
}
