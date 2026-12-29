import { useState } from 'react';
import { Loader2 } from 'lucide-react';
import {
  PAYMENT_METHOD_LABELS,
  SETTLEMENT_CHECK_METHODS,
  SETTLEMENT_CHECK_SOURCES,
} from '@pos/core';
import type {
  SettlementCheck,
  SettlementCheckMethod,
  SettlementExpectedByMethod,
  SettlementOperation,
} from '@pos/core';
import { PaymentCorrectionDialog } from '@/components/session/PaymentCorrectionDialog';
import {
  SettlementAdditionCancelDialog,
  SettlementAdditionDialog,
} from '@/components/session/SettlementAdditionDialog';
import { SettlementOperations } from '@/components/session/SettlementOperations';
import { Input } from '@/components/ui/input';
import { formatEurCents } from '@/lib/format';
import { cn } from '@/lib/utils';

export type SettlementDeclared = Record<SettlementCheckMethod, string>;

export const EMPTY_SETTLEMENT_DECLARED: SettlementDeclared = { cb: '', cheque: '' };

export const SETTLEMENT_DECLARED_LABEL: Record<SettlementCheckMethod, string> = {
  cb: 'Total de la télécollecte du TPE',
  cheque: 'Total des chèques du tiroir',
};

const VARIANCE_HELP: Record<SettlementCheckMethod, { more: string; less: string }> = {
  cb: {
    more: 'Le TPE a encaissé plus que la caisse : une vente carte n’a pas de ticket, ou un ticket a été saisi avec un autre moyen de paiement.',
    less: 'La caisse compte plus de carte que le TPE : un ticket a été saisi en carte à tort, ou un paiement n’est pas passé sur le TPE.',
  },
  cheque: {
    more: 'Le tiroir contient plus de chèques que la caisse : un chèque n’a pas de ticket, ou un ticket a été saisi avec un autre moyen de paiement.',
    less: 'La caisse compte plus de chèques que le tiroir : un ticket a été saisi en chèque à tort, ou un chèque manque.',
  },
};

export interface SettlementCheckPanelProps {
  /** Attendu de la session ; `null` tant qu'il n'est pas lu. */
  expected: SettlementExpectedByMethod | null;
  loading: boolean;
  /** Lecture des règlements impossible : le contrôle ne bloque pas la clôture. */
  unavailable: boolean;
  declared: SettlementDeclared;
  onDeclaredChange: (next: SettlementDeclared) => void;
  /** Contrôles déjà calculés (moyens dont le relevé est saisi et valide). */
  checks: ReadonlyArray<SettlementCheck | null>;
  reason: string;
  onReasonChange: (next: string) => void;
  /** Session périmée : plus aucun ticket ne peut y être ajouté. */
  stale: boolean;
  sessionId: string;
  /** Opérations de la session, au moyen en vigueur (corrections appliquées). */
  operations: readonly SettlementOperation[];
  parkedTotals: readonly number[];
  correctDisabledReason: string | null;
}

/**
 * Contrôle carte et chèques avant le Z : l'opérateur relève le total de la télécollecte du TPE
 * et le total des chèques du tiroir ; l'écart avec la caisse s'affiche tant qu'un ticket manquant
 * peut encore être saisi. Un écart conservé exige un motif, tracé dans les notes de la session.
 */
export function SettlementCheckPanel({
  expected,
  loading,
  unavailable,
  declared,
  onDeclaredChange,
  checks,
  reason,
  onReasonChange,
  stale,
  sessionId,
  operations,
  parkedTotals,
  correctDisabledReason,
}: SettlementCheckPanelProps) {
  const [correcting, setCorrecting] = useState<{
    operation: SettlementOperation;
    suggested: SettlementCheckMethod;
  } | null>(null);
  const [adding, setAdding] = useState<{
    method: SettlementCheckMethod;
    varianceCents: number | null;
  } | null>(null);
  const [cancelling, setCancelling] = useState<SettlementOperation | null>(null);
  const hasVariance = checks.some((c) => c !== null && c.variance_cents !== 0);
  return (
    <section
      className="flex flex-col gap-3 rounded-2xl border border-border bg-bg p-4"
      data-testid="settlement-check"
    >
      <div>
        <h3 className="text-lg font-semibold">Contrôle carte et chèques</h3>
        <p className="text-sm text-muted">
          Relevez le total du ticket de télécollecte du TPE et le total des chèques du tiroir : ils
          doivent correspondre à la caisse, car c’est ce que la banque encaissera.
        </p>
      </div>
      {loading && (
        <p className="flex items-center gap-2 text-sm text-muted">
          <Loader2 className="h-4 w-4 animate-spin" /> Lecture des règlements de la session…
        </p>
      )}
      {unavailable && (
        <p
          className="rounded-xl bg-warning/10 px-3 py-2 text-sm text-warning"
          data-testid="settlement-check-unavailable"
        >
          Règlements de la session illisibles : le contrôle est impossible. Comparez le Z au ticket
          de télécollecte après la clôture.
        </p>
      )}
      {expected &&
        SETTLEMENT_CHECK_METHODS.map((method, i) => {
          const e = expected[method];
          const check = checks[i] ?? null;
          const invalid = declared[method] !== '' && check === null;
          const variance = check?.variance_cents ?? null;
          return (
            <div
              key={method}
              className="grid grid-cols-[1fr_220px_150px] items-center gap-3 rounded-xl border border-border bg-surface px-3 py-2"
              data-testid={`settlement-row-${method}`}
            >
              <div className="min-w-0">
                <p className="font-medium">{PAYMENT_METHOD_LABELS[method]}</p>
                <p className="text-sm text-muted">
                  Caisse{' '}
                  <span
                    className="font-semibold tabular text-text"
                    data-testid={`settlement-expected-${method}`}
                    data-cents={e.amount_cents}
                  >
                    {formatEurCents(e.amount_cents)}
                  </span>{' '}
                  · {e.count} opération(s)
                </p>
              </div>
              <Input
                value={declared[method]}
                onChange={(ev) => onDeclaredChange({ ...declared, [method]: ev.target.value })}
                inputMode="decimal"
                placeholder="0,00"
                className={cn('h-12 text-right tabular', invalid && 'border-danger')}
                aria-label={SETTLEMENT_DECLARED_LABEL[method]}
                aria-invalid={invalid}
                title={SETTLEMENT_DECLARED_LABEL[method]}
                data-testid={`settlement-declared-${method}`}
              />
              <p
                className={cn(
                  'text-right text-sm font-semibold tabular',
                  variance === null
                    ? 'text-muted'
                    : variance === 0
                      ? 'text-success'
                      : 'text-danger',
                )}
                data-testid={`settlement-variance-${method}`}
              >
                {variance === null
                  ? `${SETTLEMENT_CHECK_SOURCES[method]} à saisir`
                  : variance === 0
                    ? 'Conforme'
                    : `Écart ${variance > 0 ? '+' : ''}${formatEurCents(variance)}`}
              </p>
              {variance !== null && variance !== 0 && (
                <p className="col-span-3 text-sm text-danger" role="alert">
                  {variance > 0 ? VARIANCE_HELP[method].more : VARIANCE_HELP[method].less}
                </p>
              )}
              <SettlementOperations
                method={method}
                operations={operations}
                varianceCents={variance}
                parkedTotals={parkedTotals}
                onCorrect={(operation) => setCorrecting({ operation, suggested: method })}
                onAdd={() => setAdding({ method, varianceCents: variance })}
                onCancelAddition={setCancelling}
                correctDisabledReason={correctDisabledReason}
              />
            </div>
          );
        })}
      {hasVariance && (
        <label className="flex flex-col gap-1.5 text-sm text-danger">
          {stale
            ? 'Session de la veille : aucun ticket ne peut plus y être ajouté, mais un moyen ou un montant erroné peut être corrigé et une opération manquante ajoutée ci-dessus. Sinon, indiquez le motif de l’écart : il sera conservé avec la clôture.'
            : 'Corrigez l’écart avant de clôturer (opération manquante à ajouter, moyen ou montant à corriger ci-dessus), ou indiquez son motif : il sera conservé avec la clôture.'}
          <Input
            value={reason}
            onChange={(ev) => onReasonChange(ev.target.value)}
            placeholder="Motif de l’écart (ex. commande web réglée sur le TPE)"
            aria-label="Motif de l’écart carte ou chèques"
            data-testid="settlement-reason"
          />
        </label>
      )}
      <PaymentCorrectionDialog
        sessionId={sessionId}
        operation={correcting?.operation ?? null}
        suggested={correcting?.suggested ?? null}
        onClose={() => setCorrecting(null)}
      />
      {adding && (
        <SettlementAdditionDialog
          method={adding.method}
          varianceCents={adding.varianceCents}
          sessionId={sessionId}
          stale={stale}
          onClose={() => setAdding(null)}
        />
      )}
      {cancelling && (
        <SettlementAdditionCancelDialog
          operation={cancelling}
          sessionId={sessionId}
          onClose={() => setCancelling(null)}
        />
      )}
    </section>
  );
}
