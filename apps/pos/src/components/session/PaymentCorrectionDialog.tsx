import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import { CORRECTABLE_METHODS, PAYMENT_METHOD_LABELS, isPaymentMethod } from '@pos/core';
import type { CorrectableMethod, SettlementOperation } from '@pos/core';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { PAYMENT_CORRECTIONS_KEY } from '@/hooks/usePaymentCorrections';
import { describeApiError } from '@/lib/edge';
import { formatDateTime, formatEurCents } from '@/lib/format';
import { rpc } from '@/lib/supabase';
import { cn } from '@/lib/utils';
import { useUiStore } from '@/stores/uiStore';
import type { CorrectPaymentMethodResult } from '@/types/pos';

const REASON_PRESETS = ['Erreur de moyen de paiement à la caisse', 'Client ayant changé de moyen'];

const REFERENCE_LABEL: Partial<Record<CorrectableMethod, string>> = {
  cheque: 'N° de chèque',
  gift_ucia: 'N° du chèque cadeau',
  transfer: 'Référence du virement',
};

const label = (m: string): string => (isPaymentMethod(m) ? PAYMENT_METHOD_LABELS[m] : m);

export interface PaymentCorrectionDialogProps {
  sessionId: string;
  /** Règlement à corriger ; `null` : fenêtre fermée. */
  operation: SettlementOperation | null;
  /** Moyen proposé d'office (celui de la ligne en écart). */
  suggested: CorrectableMethod | null;
  onClose: () => void;
}

/**
 * Correction du moyen de paiement d'un ticket de la session ouverte (0.8.0). Le ticket n'est pas
 * modifié : le serveur ajoute une correction tracée au JET (`pos_correct_payment_method`), dont
 * tiennent compte le contrôle carte et chèques et les espèces attendues.
 */
export function PaymentCorrectionDialog({
  sessionId,
  operation,
  suggested,
  onClose,
}: PaymentCorrectionDialogProps) {
  const qc = useQueryClient();
  const toast = useUiStore((s) => s.toast);
  const [method, setMethod] = useState<CorrectableMethod | null>(null);
  const [reason, setReason] = useState('');
  const [reference, setReference] = useState('');
  const [pending, setPending] = useState(false);
  // Clé d'idempotence fixée à l'ouverture : un nouvel essai après coupure ne double rien.
  const clientId = useRef<string>(crypto.randomUUID());

  useEffect(() => {
    if (!operation) return;
    clientId.current = crypto.randomUUID();
    setMethod(suggested !== null && suggested !== operation.method ? suggested : null);
    setReason(REASON_PRESETS[0] ?? '');
    setReference('');
  }, [operation, suggested]);

  if (!operation) return null;
  const referenceLabel = method ? REFERENCE_LABEL[method] : undefined;
  const missing =
    method === null
      ? 'Choisissez le moyen réellement utilisé.'
      : reason.trim() === ''
        ? 'Motif à saisir.'
        : referenceLabel && reference.trim() === ''
          ? `${referenceLabel} à saisir.`
          : null;
  const cashDelta =
    operation.method === 'cash'
      ? -operation.amount_cents
      : method === 'cash'
        ? operation.amount_cents
        : 0;

  const submit = async (): Promise<void> => {
    if (missing !== null || method === null) return;
    setPending(true);
    try {
      await rpc<CorrectPaymentMethodResult>('pos_correct_payment_method', {
        p_payment_id: operation.id,
        p_to_method: method,
        p_reason: reason.trim(),
        p_reference: referenceLabel ? reference.trim() : null,
        p_client_correction_id: clientId.current,
      });
      await qc.invalidateQueries({ queryKey: [PAYMENT_CORRECTIONS_KEY, sessionId] });
      toast({
        title: `${operation.label} : ${label(operation.method)} corrigé en ${label(method)}`,
        variant: 'success',
      });
      onClose();
    } catch (e) {
      toast({
        title: 'Correction non enregistrée',
        description: describeApiError(e),
        variant: 'danger',
      });
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open onOpenChange={(o) => !pending && !o && onClose()}>
      <DialogContent className="max-w-2xl" data-testid="payment-correction-dialog">
        <DialogHeader>
          <DialogTitle>Corriger le moyen de paiement</DialogTitle>
          <DialogDescription>
            {operation.label} du {formatDateTime(operation.at)} :{' '}
            {formatEurCents(operation.amount_cents)} enregistré en {label(operation.method)}. Le
            ticket reste inchangé, la correction est tracée au journal et imprimée sur le Z.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-2">
          <p className="text-sm text-muted">Moyen réellement utilisé</p>
          <div className="grid grid-cols-3 gap-2">
            {CORRECTABLE_METHODS.filter((m) => m !== operation.method).map((m) => (
              <Button
                key={m}
                type="button"
                size="touch"
                variant={method === m ? 'default' : 'secondary'}
                aria-pressed={method === m}
                onClick={() => setMethod(m)}
                data-testid={`payment-correction-method-${m}`}
              >
                {PAYMENT_METHOD_LABELS[m]}
              </Button>
            ))}
          </div>
        </div>
        {referenceLabel && (
          <label className="flex flex-col gap-1.5 text-sm text-muted">
            {referenceLabel}
            <Input
              value={reference}
              maxLength={60}
              onChange={(e) => setReference(e.target.value)}
              data-testid="payment-correction-reference"
            />
          </label>
        )}
        <label className="flex flex-col gap-1.5 text-sm text-muted">
          Motif
          <Input
            value={reason}
            maxLength={200}
            onChange={(e) => setReason(e.target.value)}
            data-testid="payment-correction-reason"
          />
        </label>
        <div className="flex flex-wrap gap-2">
          {REASON_PRESETS.map((p) => (
            <button
              key={p}
              type="button"
              className={cn(
                'rounded-full border border-border px-3 py-1 text-sm',
                reason === p && 'border-accent text-accent',
              )}
              onClick={() => setReason(p)}
            >
              {p}
            </button>
          ))}
        </div>
        {method !== null && cashDelta !== 0 && (
          <p className="rounded-xl bg-warning/10 px-3 py-2 text-sm text-warning">
            Espèces attendues dans le tiroir : {cashDelta > 0 ? '+' : ''}
            {formatEurCents(cashDelta)}.
          </p>
        )}
        <DialogFooter>
          {missing && <p className="mr-auto self-center text-sm text-muted">{missing}</p>}
          <Button variant="ghost" onClick={onClose} disabled={pending}>
            Annuler
          </Button>
          <Button
            size="touch"
            disabled={missing !== null || pending}
            onClick={() => void submit()}
            data-testid="payment-correction-submit"
          >
            {pending ? <Loader2 className="h-5 w-5 animate-spin" /> : null} Enregistrer la
            correction
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
