import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import {
  PAYMENT_METHOD_LABELS,
  VAT_RATES_FR,
  computeCart,
  parseEuroToCents,
  type CheckoutPayload,
  type SettlementAdditionNature,
  type SettlementCheckMethod,
  type SettlementOperation,
} from '@pos/core';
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
import { SETTLEMENT_ADDITIONS_KEY } from '@/hooks/usePaymentCorrections';
import { SESSION_SETTLEMENTS_KEY } from '@/hooks/useSessionSettlements';
import { TODAY_TICKETS_KEY } from '@/hooks/useTodayTickets';
import { isNetworkFailure } from '@/lib/apiError';
import { saveReceipt } from '@/lib/db';
import { describeApiError, edge } from '@/lib/edge';
import { env } from '@/lib/env';
import { formatDateTime, formatEurCents, formatVatRate } from '@/lib/format';
import { rpc } from '@/lib/supabase';
import { cn } from '@/lib/utils';
import { useSessionStore } from '@/stores/sessionStore';
import { useUiStore } from '@/stores/uiStore';
import type { SettlementAdditionResult } from '@/types/pos';

const NATURES: ReadonlyArray<{ nature: SettlementAdditionNature; label: string }> = [
  { nature: 'vente_sans_ticket', label: 'Vente sans ticket' },
  { nature: 'hors_vente', label: 'Encaissement hors vente' },
  { nature: 'regularisation', label: 'Déjà comptée avant' },
];

const REASON_PRESETS: Record<SettlementAdditionNature, readonly string[]> = {
  vente_sans_ticket: ['Vente encaissée sans ticket en caisse'],
  hors_vente: ['Commande du site réglée au magasin', 'Règlement d’une facture'],
  regularisation: ['Ajoutée sans ticket dans la session précédente'],
};

const HELP: Record<SettlementAdditionNature, string> = {
  vente_sans_ticket:
    'La vente entre dans le chiffre d’affaires et la TVA : un vrai ticket est créé, sans relancer le TPE.',
  hors_vente:
    'Pour un règlement qui n’est pas une vente de la caisse (commande du site, facture). Il ne compte ni dans le chiffre d’affaires ni dans la TVA.',
  regularisation:
    'Pour un ticket fait aujourd’hui alors que le règlement a déjà été compté dans la session précédente. Le montant est retiré du contrôle, le ticket reste.',
};

/** Requête figée au premier envoi : un nouvel essai renvoie exactement la même. */
type Attempt =
  { kind: 'ticket'; payload: CheckoutPayload } | { kind: 'rpc'; params: Record<string, unknown> };

export interface SettlementAdditionDialogProps {
  method: SettlementCheckMethod;
  sessionId: string;
  /** Session périmée : elle n'accepte plus de ticket. */
  stale: boolean;
  /** Écart du moyen ; `null` si le relevé n'est pas saisi. */
  varianceCents: number | null;
  onClose: () => void;
}

/**
 * Ajout d'une opération carte ou chèque absente de la caisse, pendant le pointage de clôture.
 * Une vente crée un ticket ordinaire (`pos-checkout`) tant que la session en accepte. Le reste passe
 * par `pos_add_settlement_operation` : ligne tracée au JET, hors chiffre d'affaires.
 */
export function SettlementAdditionDialog({
  method,
  sessionId,
  stale,
  varianceCents,
  onClose,
}: SettlementAdditionDialogProps) {
  const qc = useQueryClient();
  const toast = useUiStore((s) => s.toast);
  const register = useSessionStore((s) => s.register);
  const variance = varianceCents ?? 0;
  const [nature, setNature] = useState<SettlementAdditionNature | null>(
    variance >= 0 ? 'vente_sans_ticket' : null,
  );
  const [amountInput, setAmountInput] = useState(
    variance === 0 ? '' : (Math.abs(variance) / 100).toFixed(2).replace('.', ','),
  );
  const [refunded, setRefunded] = useState(variance < 0);
  const [label, setLabel] = useState('');
  const [vatRate, setVatRate] = useState<string>(VAT_RATES_FR[0]);
  const [reference, setReference] = useState('');
  const [reason, setReason] = useState(REASON_PRESETS.vente_sans_ticket[0] ?? '');
  const [pending, setPending] = useState(false);
  // Réponse perdue : l'opération existe peut-être. Champs verrouillés, même requête renvoyée.
  const [uncertain, setUncertain] = useState(false);
  const attempt = useRef<Attempt | null>(null);

  const refresh = async (): Promise<void> => {
    await Promise.all([
      qc.invalidateQueries({ queryKey: [SESSION_SETTLEMENTS_KEY, sessionId] }),
      qc.invalidateQueries({ queryKey: [SETTLEMENT_ADDITIONS_KEY, sessionId] }),
      qc.invalidateQueries({ queryKey: TODAY_TICKETS_KEY }),
    ]);
  };
  const close = (): void => {
    if (pending) return;
    if (uncertain) void refresh();
    onClose();
  };

  const asTicket = nature === 'vente_sans_ticket' && !stale;
  const typed = amountInput.trim() === '' ? null : parseEuroToCents(amountInput);
  const amount = typed !== null && typed > 0 ? typed : null;
  const signed =
    amount === null
      ? null
      : nature === 'regularisation' || (nature === 'hors_vente' && refunded)
        ? -amount
        : amount;
  const missing =
    nature === null
      ? 'Choisissez le type d’opération.'
      : amount === null
        ? 'Montant à saisir.'
        : asTicket && label.trim() === ''
          ? 'Article ou service vendu à saisir.'
          : method === 'cheque' && reference.trim() === ''
            ? 'N° de chèque à saisir.'
            : reason.trim() === ''
              ? 'Motif à saisir.'
              : asTicket && !register
                ? 'Caisse non chargée.'
                : null;

  const changeNature = (next: SettlementAdditionNature): void => {
    setNature(next);
    setReason(REASON_PRESETS[next][0] ?? '');
  };

  const buildAttempt = (): Attempt | null => {
    if (missing !== null || nature === null || amount === null || signed === null) return null;
    if (!asTicket) {
      return {
        kind: 'rpc',
        params: {
          p_session_id: sessionId,
          p_method: method,
          p_nature: nature,
          p_amount_cents: signed,
          p_reason: reason.trim(),
          p_reference: reference.trim() || null,
          p_client_addition_id: crypto.randomUUID(),
        },
      };
    }
    if (!register) return null;
    const totals = computeCart([
      {
        line_no: 1,
        label: label.trim(),
        qty: 1,
        unit_price_ttc_cents: amount,
        vat_rate: vatRate,
      },
    ]);
    return {
      kind: 'ticket',
      payload: {
        client_txn_id: crypto.randomUUID(),
        register_id: register.id,
        session_id: sessionId,
        kind: 'sale',
        business_at: new Date().toISOString(),
        offline_queued: false,
        invoice_requested: false,
        lines: totals.lines.map((l) => ({
          line_no: l.line_no,
          product_id: null,
          ean: null,
          sku: null,
          label: l.label,
          qty: l.qty,
          unit_price_ttc_cents: l.unit_price_ttc_cents,
          vat_rate: l.vat_rate,
          discount_percent: l.discount_percent,
          eco_tax_cents: l.eco_tax_cents,
          pricing_rule_id: null,
          price_tier_title: null,
          public_price_ttc_cents: null,
        })),
        payments: [
          method === 'cb'
            ? {
                method: 'cb',
                amount_cents: amount,
                manual_fallback: true,
                tpe_response: { reason: reason.trim() },
              }
            : { method: 'cheque', amount_cents: amount, reference: reference.trim() },
        ],
        change_cents: 0,
        totals: {
          total_ht_cents: totals.total_ht_cents,
          total_vat_cents: totals.total_vat_cents,
          total_ttc_cents: totals.total_ttc_cents,
        },
        app_version: env.appVersion,
      },
    };
  };

  const submit = async (): Promise<void> => {
    const current = uncertain ? attempt.current : buildAttempt();
    if (!current) return;
    attempt.current = current;
    setPending(true);
    try {
      let title: string;
      if (current.kind === 'ticket') {
        const result = await edge.checkout(current.payload);
        void saveReceipt(result.transaction.id, result.ticket).catch(() => undefined);
        title = `Ticket n° ${result.transaction.ticket_number} créé : ${formatEurCents(current.payload.totals.total_ttc_cents)} en ${PAYMENT_METHOD_LABELS[method]}`;
      } else {
        const { addition } = await rpc<SettlementAdditionResult>(
          'pos_add_settlement_operation',
          current.params,
        );
        title = `${formatEurCents(Number(addition.amount_cents))} ajouté au contrôle ${PAYMENT_METHOD_LABELS[method]}`;
      }
      await refresh();
      toast({ title, variant: 'success' });
      onClose();
    } catch (e) {
      const lost = isNetworkFailure(e);
      // Un refus lors d'un nouvel essai ne prouve pas l'échec du premier : on reste verrouillé.
      if (lost) setUncertain(true);
      toast({
        title: lost ? 'Réponse non reçue' : 'Opération non ajoutée',
        description: lost
          ? 'L’opération est peut-être enregistrée. Appuyez sur Réessayer : elle ne sera pas doublée.'
          : describeApiError(e),
        variant: 'danger',
      });
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open onOpenChange={(o) => !o && close()}>
      <DialogContent
        className="max-h-[92vh] max-w-2xl overflow-y-auto"
        data-testid="settlement-addition-dialog"
      >
        <DialogHeader>
          <DialogTitle>
            Ajouter une opération manquante : {PAYMENT_METHOD_LABELS[method].toLowerCase()}
          </DialogTitle>
          <DialogDescription>
            {method === 'cb'
              ? 'Opération présente sur le journal du TPE mais absente de la caisse. Le TPE n’est pas relancé.'
              : 'Chèque présent dans le tiroir mais absent de la caisse.'}{' '}
            L’ajout est tracé au journal.
          </DialogDescription>
        </DialogHeader>
        <fieldset disabled={pending || uncertain} className="flex flex-col gap-3">
          <div className="grid grid-cols-3 gap-2">
            {NATURES.map((n) => (
              <Button
                key={n.nature}
                type="button"
                size="touch"
                className="whitespace-normal text-center leading-tight"
                variant={nature === n.nature ? 'default' : 'secondary'}
                aria-pressed={nature === n.nature}
                onClick={() => changeNature(n.nature)}
                data-testid={`settlement-addition-nature-${n.nature}`}
              >
                {n.label}
              </Button>
            ))}
          </div>
          {nature && (
            <p
              className="rounded-xl bg-warning/10 px-3 py-2 text-sm text-warning"
              data-testid="settlement-addition-help"
            >
              {nature === 'vente_sans_ticket' && stale
                ? 'Cette session n’accepte plus de ticket : l’opération est seulement ajoutée au contrôle. Après l’ouverture de la nouvelle session, faites le ticket de cette vente, puis ajoutez-y une opération « Déjà comptée avant » du même montant.'
                : HELP[nature]}
            </p>
          )}
          {nature === 'hors_vente' && (
            <div className="grid grid-cols-2 gap-2">
              {[false, true].map((r) => (
                <Button
                  key={String(r)}
                  type="button"
                  variant={refunded === r ? 'default' : 'secondary'}
                  aria-pressed={refunded === r}
                  onClick={() => setRefunded(r)}
                  data-testid={`settlement-addition-${r ? 'refunded' : 'received'}`}
                >
                  {r ? 'Remboursé au client' : 'Encaissé'}
                </Button>
              ))}
            </div>
          )}
          <label className="flex flex-col gap-1.5 text-sm text-muted">
            Montant TTC{nature === 'regularisation' ? ' à retirer du contrôle' : ''}
            <Input
              value={amountInput}
              inputMode="decimal"
              placeholder="0,00"
              onChange={(e) => setAmountInput(e.target.value)}
              data-testid="settlement-addition-amount"
            />
          </label>
          {asTicket && (
            <>
              <label className="flex flex-col gap-1.5 text-sm text-muted">
                Article ou service vendu (imprimé sur le ticket)
                <Input
                  value={label}
                  maxLength={120}
                  onChange={(e) => setLabel(e.target.value)}
                  data-testid="settlement-addition-label"
                />
              </label>
              <div className="flex flex-col gap-1.5">
                <p className="text-sm text-muted">Taux de TVA</p>
                <div className="grid grid-cols-5 gap-2">
                  {VAT_RATES_FR.map((r) => (
                    <Button
                      key={r}
                      type="button"
                      variant={vatRate === r ? 'default' : 'secondary'}
                      aria-pressed={vatRate === r}
                      onClick={() => setVatRate(r)}
                      data-testid={`settlement-addition-vat-${r}`}
                    >
                      {formatVatRate(r)}
                    </Button>
                  ))}
                </div>
              </div>
              <p className="text-sm text-muted">
                Le stock des articles n’est pas modifié. Pour vendre un article du catalogue, passez
                par l’écran Vente.
              </p>
            </>
          )}
          <label className="flex flex-col gap-1.5 text-sm text-muted">
            {method === 'cheque' ? 'N° de chèque' : 'Référence (facultatif)'}
            <Input
              value={reference}
              maxLength={60}
              disabled={asTicket && method === 'cb'}
              onChange={(e) => setReference(e.target.value)}
              data-testid="settlement-addition-reference"
            />
          </label>
          <label className="flex flex-col gap-1.5 text-sm text-muted">
            Motif
            <Input
              value={reason}
              maxLength={200}
              onChange={(e) => setReason(e.target.value)}
              data-testid="settlement-addition-reason"
            />
          </label>
          {nature && REASON_PRESETS[nature].length > 1 && (
            <div className="flex flex-wrap gap-2">
              {REASON_PRESETS[nature].map((p) => (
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
          )}
        </fieldset>
        {uncertain && (
          <p className="rounded-xl bg-danger/10 px-3 py-2 text-sm text-danger" role="alert">
            Réponse du serveur non reçue. Appuyez sur Réessayer. Si vous fermez, vérifiez la liste
            des opérations avant de recommencer.
          </p>
        )}
        <DialogFooter>
          {missing && !uncertain && (
            <p className="mr-auto self-center text-sm text-muted">{missing}</p>
          )}
          <Button variant="ghost" onClick={close} disabled={pending}>
            {uncertain ? 'Fermer' : 'Annuler'}
          </Button>
          <Button
            size="touch"
            disabled={pending || (!uncertain && missing !== null)}
            onClick={() => void submit()}
            data-testid="settlement-addition-submit"
          >
            {pending ? <Loader2 className="h-5 w-5 animate-spin" /> : null}{' '}
            {uncertain ? 'Réessayer' : asTicket ? 'Créer le ticket' : 'Ajouter au contrôle'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export interface SettlementAdditionCancelDialogProps {
  operation: SettlementOperation;
  sessionId: string;
  onClose: () => void;
}

/** Annulation d'un ajout : une ligne inverse liée est écrite, rien n'est effacé. */
export function SettlementAdditionCancelDialog({
  operation,
  sessionId,
  onClose,
}: SettlementAdditionCancelDialogProps) {
  const qc = useQueryClient();
  const toast = useUiStore((s) => s.toast);
  const [reason, setReason] = useState('Ajout par erreur');
  const [pending, setPending] = useState(false);
  const clientId = useRef<string>(crypto.randomUUID());
  useEffect(() => {
    clientId.current = crypto.randomUUID();
  }, [operation.id]);

  const submit = async (): Promise<void> => {
    setPending(true);
    try {
      await rpc<SettlementAdditionResult>('pos_cancel_settlement_addition', {
        p_addition_id: operation.id,
        p_reason: reason.trim(),
        p_client_addition_id: clientId.current,
      });
      await qc.invalidateQueries({ queryKey: [SETTLEMENT_ADDITIONS_KEY, sessionId] });
      toast({ title: 'Ajout annulé', variant: 'success' });
      onClose();
    } catch (e) {
      toast({
        title: 'Annulation non enregistrée',
        description: describeApiError(e),
        variant: 'danger',
      });
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open onOpenChange={(o) => !pending && !o && onClose()}>
      <DialogContent data-testid="settlement-addition-cancel-dialog">
        <DialogHeader>
          <DialogTitle>Annuler l’ajout</DialogTitle>
          <DialogDescription>
            {operation.label} du {formatDateTime(operation.at)} :{' '}
            {formatEurCents(operation.amount_cents)}. L’opération sort du contrôle. L’ajout et son
            annulation restent tracés et imprimés sur le Z.
          </DialogDescription>
        </DialogHeader>
        <label className="flex flex-col gap-1.5 text-sm text-muted">
          Motif
          <Input
            value={reason}
            maxLength={200}
            onChange={(e) => setReason(e.target.value)}
            data-testid="settlement-addition-cancel-reason"
          />
        </label>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose} disabled={pending}>
            Fermer
          </Button>
          <Button
            size="touch"
            disabled={pending || reason.trim() === ''}
            onClick={() => void submit()}
            data-testid="settlement-addition-cancel-submit"
          >
            {pending ? <Loader2 className="h-5 w-5 animate-spin" /> : null} Annuler l’ajout
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
