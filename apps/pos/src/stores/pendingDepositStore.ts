import type { DepositMethod } from '@pos/core';
import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';
import { isApiError } from '@/lib/apiError';

/** Versement sur un devis, ou remboursement du solde non imputé d'un acompte. */
export type DepositTarget =
  | {
      kind: 'deposit';
      customerAccountId: string;
      customerName: string;
      passageContactName?: string;
      quoteId: string | null;
      quoteNumber: string | null;
      /** Total TTC du devis (centimes), plafond de l'acompte. */
      quoteTotalTtcCents: number | null;
    }
  | {
      kind: 'refund';
      depositId: string;
      depositCode: string;
      customerName: string;
      quoteNumber: string | null;
      availableCents: number;
    };

/**
 * Acompte (ou remboursement) envoyé dont la réponse n'est pas confirmée. Écrit de façon synchrone
 * AVANT l'appel serveur : fermeture, rechargement ou crash rejouent la même `client_deposit_id`,
 * que le serveur dédoublonne. Une seule opération à la fois : un nouvel acompte attend sa résolution.
 */
export interface PendingDeposit {
  client_deposit_id: string;
  target: DepositTarget;
  method: DepositMethod;
  amount_cents: number;
  reference: string | null;
  /** Motif, pour un remboursement. */
  reason: string | null;
  tpe_response?: unknown;
  manual_fallback?: boolean;
  created_at: string;
}

interface PendingDepositState {
  pending: PendingDeposit | null;
  save: (p: PendingDeposit) => void;
  /** Résolution : ne touche que l'opération désignée. */
  clear: (clientDepositId: string) => void;
}

export const PENDING_DEPOSIT_STORAGE_KEY = 'pos.pending-deposit.v1';

export const usePendingDepositStore = create<PendingDepositState>()(
  persist(
    (set) => ({
      pending: null,
      save: (pending) => set({ pending }),
      clear: (id) => set((s) => (s.pending?.client_deposit_id === id ? { pending: null } : s)),
    }),
    {
      name: PENDING_DEPOSIT_STORAGE_KEY,
      version: 1,
      storage: createJSONStorage(() => localStorage),
    },
  ),
);

/**
 * Vrai si le serveur a refusé l'opération APRÈS avoir cherché sa clé d'idempotence : elle n'existe
 * donc pas. Réseau, 5xx et refus d'accès (testé avant la clé) ne prouvent rien. Au rejeu, `NOT_FOUND`
 * non plus : `pos-deposit` contrôle le client avant la clé, et un envoi antérieur a pu aboutir.
 */
export function isDefiniteDepositRefusal(e: unknown, replay = false): boolean {
  if (!isApiError(e)) return false;
  if (replay && e.code === 'NOT_FOUND') return false;
  if (['NETWORK', 'TIMEOUT', 'INTERNAL', 'UNAUTHORIZED'].includes(e.code)) return false;
  return (
    e.status !== undefined &&
    e.status >= 400 &&
    e.status < 500 &&
    ![401, 403, 429].includes(e.status)
  );
}
