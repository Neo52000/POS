import { useState } from 'react';
import { ChevronDown, ChevronRight, Pencil, Plus, Undo2 } from 'lucide-react';
import { PAYMENT_METHOD_LABELS, isPaymentMethod, varianceHints } from '@pos/core';
import type {
  SettlementCheckMethod,
  SettlementOperation,
  SettlementOperationLock,
  VarianceHint,
} from '@pos/core';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { formatDateTime, formatEurCents } from '@/lib/format';

const methodLabel = (m: string): string => (isPaymentMethod(m) ? PAYMENT_METHOD_LABELS[m] : m);

const LOCK_HELP: Record<SettlementOperationLock, string> = {
  deposit: 'Acompte : à corriger depuis l’écran Acomptes (remboursement puis nouvel acompte)',
  tpe_confirmed: 'Paiement confirmé par le TPE : le moyen et le montant sont certains',
  zero_amount: 'Montant nul une fois la monnaie rendue : rien à corriger',
  addition: 'Opération ajoutée au contrôle : annulez-la puis recommencez',
};

function hintText(h: VarianceHint, method: SettlementCheckMethod): string {
  const op = `${h.operation.label} (${formatDateTime(h.operation.at)})`;
  const m = methodLabel(method);
  switch (h.kind) {
    case 'wrong_method_elsewhere':
      return `${op} a exactement le montant de l’écart mais il est en ${methodLabel(h.operation.method)}. S’il a été réglé en ${m}, corrigez-le.`;
    case 'wrong_method_here':
      return `${op} a exactement le montant de l’écart. S’il n’a pas été réglé en ${m}, corrigez-le.`;
    case 'double_debit':
      return `${op} a exactement le montant de l’écart : le client a peut-être été débité deux fois. Vérifiez le journal du TPE.`;
  }
}

export interface SettlementOperationsProps {
  method: SettlementCheckMethod;
  /** Toutes les opérations de la session, tous moyens confondus. */
  operations: readonly SettlementOperation[];
  /** Écart du moyen ; `null` tant que le relevé n'est pas saisi. */
  varianceCents: number | null;
  /** Montants des tickets en attente (sans valeur fiscale), cause fréquente d'un écart. */
  parkedTotals: readonly number[];
  onCorrect: (operation: SettlementOperation) => void;
  /** Ajout d'une opération absente de la caisse. */
  onAdd: () => void;
  onCancelAddition: (operation: SettlementOperation) => void;
  /** Correction impossible pour l'instant (hors ligne, formation), `null` sinon. */
  correctDisabledReason: string | null;
}

/**
 * Détail des opérations d'un moyen de paiement, à pointer contre le relevé du TPE ou les chèques
 * du tiroir. Ouvert d'office quand il y a un écart, avec les pistes de même montant en tête.
 */
export function SettlementOperations({
  method,
  operations,
  varianceCents,
  parkedTotals,
  onCorrect,
  onAdd,
  onCancelAddition,
  correctDisabledReason,
}: SettlementOperationsProps) {
  const variance = varianceCents ?? 0;
  const [toggled, setToggled] = useState<boolean | null>(null);
  const [showOthers, setShowOthers] = useState(false);
  const open = toggled ?? variance !== 0;
  const own = operations.filter((o) => o.method === method);
  const others = operations.filter((o) => o.method !== method);
  const hints = varianceHints(operations, method, variance);
  const parkedMatch = variance > 0 && parkedTotals.includes(variance);
  const Chevron = open ? ChevronDown : ChevronRight;

  const row = (o: SettlementOperation) => {
    const blocked = o.lock ? LOCK_HELP[o.lock] : correctDisabledReason;
    return (
      <li
        key={`${o.source}-${o.id}`}
        className="flex items-center gap-3 border-t border-border py-1.5 text-sm"
        data-testid="settlement-operation"
        data-cents={o.amount_cents}
        data-method={o.method}
      >
        <span className="w-32 shrink-0 tabular text-muted">{formatDateTime(o.at)}</span>
        <span className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          <span className="font-medium">{o.label}</span>
          {o.method !== method && <Badge variant="outline">{methodLabel(o.method)}</Badge>}
          {o.reference && <span className="text-muted">réf. {o.reference}</span>}
          {o.corrected && (
            <Badge variant="warning">Corrigé, ticket en {methodLabel(o.original_method)}</Badge>
          )}
          {o.amount_corrected && (
            <Badge variant="warning" data-testid="settlement-operation-amount-corrected">
              Montant corrigé, ticket {formatEurCents(o.original_amount_cents)}
            </Badge>
          )}
          {o.tpe_confirmed && <Badge variant="success">Confirmé TPE</Badge>}
          {o.manual_fallback && <Badge variant="muted">Saisie manuelle</Badge>}
          {o.source === 'addition' && <Badge variant="warning">Ajouté au contrôle</Badge>}
        </span>
        <span className="w-24 shrink-0 text-right font-semibold tabular">
          {formatEurCents(o.amount_cents)}
        </span>
        {o.source === 'addition' ? (
          <Button
            type="button"
            variant="secondary"
            disabled={correctDisabledReason !== null}
            title={correctDisabledReason ?? 'Retirer cette opération du contrôle'}
            aria-label={`Annuler l’ajout ${o.label}`}
            onClick={() => onCancelAddition(o)}
            data-testid="settlement-addition-cancel"
          >
            <Undo2 className="h-4 w-4" /> Annuler
          </Button>
        ) : (
          <Button
            type="button"
            variant="secondary"
            disabled={blocked !== null}
            title={blocked ?? 'Corriger le moyen ou le montant'}
            aria-label={`Corriger ${o.label}`}
            onClick={() => onCorrect(o)}
            data-testid="settlement-operation-correct"
          >
            <Pencil className="h-4 w-4" /> Corriger
          </Button>
        )}
      </li>
    );
  };

  return (
    <div className="col-span-3" data-testid={`settlement-operations-${method}`}>
      <button
        type="button"
        className="flex min-h-11 items-center gap-1 text-sm underline"
        aria-expanded={open}
        onClick={() => setToggled(!open)}
        data-testid={`settlement-operations-toggle-${method}`}
      >
        <Chevron className="h-4 w-4" />
        {open ? 'Masquer les opérations' : `Voir les opérations (${own.length})`}
      </button>
      {open && (
        <div className="flex flex-col gap-2">
          {(hints.length > 0 || parkedMatch) && (
            <ul
              className="flex flex-col gap-1 rounded-xl bg-warning/10 px-3 py-2 text-sm text-warning"
              data-testid={`settlement-hints-${method}`}
            >
              {hints.map((h) => (
                <li key={`${h.kind}-${h.operation.id}`}>{hintText(h, method)}</li>
              ))}
              {parkedMatch && (
                <li>
                  Un ticket en attente a exactement le montant de l’écart : il a peut-être été réglé
                  sans être encaissé en caisse.
                </li>
              )}
            </ul>
          )}
          {variance !== 0 && hints.length === 0 && !parkedMatch && (
            <p
              className="rounded-xl bg-warning/10 px-3 py-2 text-sm text-warning"
              data-testid={`settlement-compare-${method}`}
            >
              Aucune opération n’a exactement le montant de l’écart. Comparez ligne par ligne avec{' '}
              {method === 'cb' ? 'le journal du TPE' : 'les chèques du tiroir'} : si un montant
              diffère, utilisez Corriger puis « Le montant ». S’il manque une opération, ajoutez-la.
            </p>
          )}
          {own.length > 0 ? (
            <ul>{own.map(row)}</ul>
          ) : (
            <p className="text-sm text-muted">Aucune opération enregistrée avec ce moyen.</p>
          )}
          <Button
            type="button"
            variant="secondary"
            className="self-start"
            disabled={correctDisabledReason !== null}
            title={correctDisabledReason ?? undefined}
            onClick={onAdd}
            data-testid={`settlement-add-${method}`}
          >
            <Plus className="h-4 w-4" /> Ajouter une opération manquante
          </Button>
          {others.length > 0 && (
            <div>
              <button
                type="button"
                className="min-h-11 text-sm underline"
                aria-expanded={showOthers}
                onClick={() => setShowOthers(!showOthers)}
                data-testid={`settlement-others-toggle-${method}`}
              >
                {showOthers ? 'Masquer' : 'Voir'} les opérations réglées autrement ({others.length})
              </button>
              {showOthers && <ul>{others.map(row)}</ul>}
              {!showOthers && (
                <ul>
                  {others
                    .filter((o) =>
                      hints.some(
                        (h) => h.kind === 'wrong_method_elsewhere' && h.operation.id === o.id,
                      ),
                    )
                    .map(row)}
                </ul>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
