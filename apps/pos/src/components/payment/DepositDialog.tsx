import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Banknote, CheckCircle2, CreditCard, FileCheck, Landmark, Loader2 } from 'lucide-react';
import {
  DEPOSIT_METHODS,
  PAYMENT_METHOD_LABELS,
  parseEuroToCents,
  suggestedDepositCents,
} from '@pos/core';
import type { DepositMethod } from '@pos/core';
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
import { DEPOSITS_KEY } from '@/hooks/useDeposits';
import { useIsAdmin } from '@/hooks/useIsAdmin';
import { usePrinter } from '@/hooks/usePrinter';
import { depositInvoiceHtml, depositReceipt } from '@/lib/deposits';
import { describeApiError, edge, isNetworkError } from '@/lib/edge';
import { logEventNow } from '@/lib/events';
import { formatDateTime, formatEurCents } from '@/lib/format';
import { printHtml } from '@/lib/invoiceA4';
import { ABANDON_REASON_MIN } from '@/lib/offlineQueue';
import { uuidv4 } from '@/lib/uuid';
import { cn } from '@/lib/utils';
import { isDefiniteDepositRefusal, usePendingDepositStore } from '@/stores/pendingDepositStore';
import type { DepositTarget, PendingDeposit } from '@/stores/pendingDepositStore';
import { useSessionStore } from '@/stores/sessionStore';
import { useTrainingStore } from '@/stores/trainingStore';
import { useUiStore } from '@/stores/uiStore';
import type { PosDeposit, RecordDepositResult } from '@/types/pos';
import { CbPaymentDialog } from './CbPaymentDialog';
import type { CbPaymentOutcome } from './CbPaymentDialog';

export type { DepositTarget };

const METHOD_ICON: Record<DepositMethod, typeof CreditCard> = {
  cb: CreditCard,
  cash: Banknote,
  cheque: FileCheck,
  transfer: Landmark,
};

export interface DepositDialogProps {
  target: DepositTarget | null;
  onOpenChange: (open: boolean) => void;
}

function centsToInput(cents: number): string {
  return cents > 0 ? (cents / 100).toFixed(2).replace('.', ',') : '';
}

/**
 * Acompte (0.6.0), hors chiffre d'affaires. Versement : montant (30 % du devis proposé), moyen
 * (CB via le TPE, espèces, chèque, virement), enregistrement `pos-deposit` puis reçu imprimé.
 * L'opération et sa clé d'idempotence sont sauvegardées avant l'envoi (`pendingDepositStore`) :
 * réponse perdue, fermeture ou rechargement se rattrapent par « Réessayer » sur la même clé, sans
 * double enregistrement ni nouveau débit. Toute ouverture reprend d'abord l'opération en suspens.
 */
export function DepositDialog({ target: requested, onOpenChange }: DepositDialogProps) {
  const open = requested !== null;
  const qc = useQueryClient();
  const toast = useUiStore((s) => s.toast);
  const offline = useUiStore((s) => s.connectivity === 'offline');
  const training = useTrainingStore((s) => s.active);
  const session = useSessionStore((s) => s.session);
  const userEmail = useSessionStore((s) => s.user?.email ?? null);
  const { printReport, openDrawer } = usePrinter();
  const [input, setInput] = useState('');
  const [method, setMethod] = useState<DepositMethod>('cb');
  const [reference, setReference] = useState('');
  const [reason, setReason] = useState('');
  const [cbOpen, setCbOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const { isAdmin } = useIsAdmin();
  /** Opération envoyée ou captée, à (ré)enregistrer à l'identique. */
  const [toRecord, setToRecord] = useState<PendingDeposit | null>(null);
  /** Opération d'une ouverture précédente, reprise avant toute nouvelle saisie. */
  const [resumed, setResumed] = useState(false);
  /** Le serveur a répondu par une erreur : abandon tracé possible. */
  const [refused, setRefused] = useState(false);
  const [abandonReason, setAbandonReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<RecordDepositResult | null>(null);
  /** Cible de la dernière opération envoyée (peut différer de la cible demandée si reprise). */
  const [boundTarget, setBoundTarget] = useState<DepositTarget | null>(null);
  const target = toRecord?.target ?? boundTarget ?? requested;

  const refund = target?.kind === 'refund';
  const cap =
    target?.kind === 'refund' ? target.availableCents : (target?.quoteTotalTtcCents ?? 100_000_000);

  useEffect(() => {
    if (!requested) return;
    const suspended = usePendingDepositStore.getState().pending;
    const initial =
      requested.kind === 'refund'
        ? requested.availableCents
        : suggestedDepositCents(requested.quoteTotalTtcCents ?? 0);
    setInput(centsToInput(suspended?.amount_cents ?? initial));
    setMethod(suspended?.method ?? (requested.kind === 'refund' ? 'cash' : 'cb'));
    setReference(suspended?.reference ?? '');
    setReason(
      suspended?.reason ?? (requested.kind === 'refund' ? 'Annulation de la commande' : ''),
    );
    setToRecord(suspended);
    setResumed(!!suspended);
    setRefused(false);
    setAbandonReason('');
    setError(null);
    setDone(null);
    setBoundTarget(null);
    setPending(false);
    setCbOpen(false);
  }, [requested]);

  const cents = input === '' ? null : parseEuroToCents(input);
  const needsRef = method === 'cheque' || method === 'transfer';
  const blocked = offline || training || !session;
  const valid =
    cents !== null &&
    cents > 0 &&
    cents <= cap &&
    (!needsRef || reference.trim().length > 0) &&
    (!refund || reason.trim().length >= 3);
  const record = async (p: PendingDeposit): Promise<void> => {
    const replay = toRecord !== null;
    const isRefund = p.target.kind === 'refund';
    // Avant l'envoi : une réponse perdue ou un rechargement rejouera la même clé.
    usePendingDepositStore.getState().save(p);
    setToRecord(p);
    if (!session || training) return;
    setPending(true);
    setError(null);
    setRefused(false);
    try {
      const common = {
        client_deposit_id: p.client_deposit_id,
        session_id: session.id,
        amount_cents: p.amount_cents,
        method: p.method,
        reference: p.reference,
        tpe_response: p.tpe_response,
        manual_fallback: p.manual_fallback ?? false,
      };
      const r =
        p.target.kind === 'refund'
          ? await edge.depositRefund({
              ...common,
              deposit_id: p.target.depositId,
              reason: p.reason ?? '',
            })
          : await edge.depositRecord({
              ...common,
              customer_account_id: p.target.customerAccountId,
              ...(p.target.passageContactName
                ? { passage_contact_name: p.target.passageContactName }
                : {}),
              quote_id: p.target.quoteId,
              quote_number: p.target.quoteNumber,
            });
      usePendingDepositStore.getState().clear(p.client_deposit_id);
      setDone(r);
      setBoundTarget(p.target);
      setToRecord(null);
      void qc.invalidateQueries({ queryKey: [DEPOSITS_KEY] });
      void qc.invalidateQueries({ queryKey: ['customers', 'quotes'] });
      toast({
        title: `${isRefund ? 'Remboursement' : 'Acompte'} ${r.deposit.deposit_code} : ${formatEurCents(p.amount_cents)}`,
        variant: 'success',
      });
      if (p.method === 'cash') void openDrawer(isRefund ? 'deposit_refund' : 'deposit');
      void printReport(depositReceipt(r.deposit, printCtx(r, p.target)));
    } catch (e) {
      if (isDefiniteDepositRefusal(e, replay) && p.method !== 'cb') {
        // Rien d'enregistré ni de débité : la saisie redevient modifiable, sous une nouvelle clé.
        usePendingDepositStore.getState().clear(p.client_deposit_id);
        setBoundTarget(p.target);
        setToRecord(null);
        setResumed(false);
        setError(describeApiError(e));
        return;
      }
      setRefused(!isNetworkError(e));
      setError(
        isNetworkError(e)
          ? p.method === 'cb'
            ? 'Réponse du serveur perdue : la CB est débitée, réessayez l’enregistrement (sans nouveau débit).'
            : 'Réponse du serveur perdue : l’opération est peut-être enregistrée. Réessayez, elle ne sera comptée qu’une fois.'
          : describeApiError(e),
      );
    } finally {
      setPending(false);
    }
  };

  const abandon = async (): Promise<void> => {
    if (!toRecord) return;
    setPending(true);
    try {
      await logEventNow('deposit_abandoned', { ...toRecord, abandon_reason: abandonReason.trim() });
      usePendingDepositStore.getState().clear(toRecord.client_deposit_id);
      toast({ title: 'Enregistrement abandonné, trace au journal', variant: 'warning' });
      onOpenChange(false);
    } catch (e) {
      setError(`Abandon impossible : ${describeApiError(e)}`);
    } finally {
      setPending(false);
    }
  };

  const printCtx = (r: RecordDepositResult, t: DepositTarget | null = target) => ({
    refundOfCode: t?.kind === 'refund' ? t.depositCode : null,
    quoteTotalTtcCents: t?.kind === 'deposit' ? t.quoteTotalTtcCents : null,
    availableCents: r.available_cents,
    sessionNumber: session?.session_number ?? null,
    operatorEmail: userEmail,
  });

  /** Nouvelle opération sur la cible affichée : clé d'idempotence neuve. */
  const newOperation = (
    p: Pick<
      PendingDeposit,
      'method' | 'amount_cents' | 'reference' | 'tpe_response' | 'manual_fallback'
    >,
    t: DepositTarget,
  ): PendingDeposit => ({
    ...p,
    client_deposit_id: uuidv4(),
    target: t,
    reason: t.kind === 'refund' ? reason.trim() : null,
    created_at: new Date().toISOString(),
  });

  const submit = (): void => {
    if (!target || !valid || cents === null || blocked) return;
    if (method === 'cb') {
      setCbOpen(true);
      return;
    }
    void record(
      newOperation(
        { method, amount_cents: cents, reference: needsRef ? reference.trim() || null : null },
        target,
      ),
    );
  };

  const onCb = (o: CbPaymentOutcome): void => {
    setCbOpen(false);
    if (!target) return;
    void record(
      newOperation(
        {
          method: 'cb',
          amount_cents: Math.abs(o.amount_cents),
          reference: null,
          tpe_response: o.tpe_response,
          manual_fallback: o.manual_fallback,
        },
        target,
      ),
    );
  };

  const close = (o: boolean): void => {
    if (o || pending || cbOpen) return;
    onOpenChange(false);
  };

  const deposit: PosDeposit | null = done?.deposit ?? null;

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="max-w-xl" data-testid="deposit-dialog">
        <DialogHeader>
          <DialogTitle>
            {refund
              ? `Rembourser l’acompte ${target?.kind === 'refund' ? target.depositCode : ''}`
              : 'Encaisser un acompte'}
          </DialogTitle>
          <DialogDescription>
            {target?.customerName}
            {target?.quoteNumber ? ` · devis ${target.quoteNumber}` : ''}
            {target?.kind === 'deposit' && target.quoteTotalTtcCents
              ? ` · ${formatEurCents(target.quoteTotalTtcCents)} TTC`
              : ''}
            {target?.kind === 'refund' ? ` · solde ${formatEurCents(target.availableCents)}` : ''}
            <br />
            Hors chiffre d’affaires et sans TVA : la TVA est constatée sur la vente du solde, qui
            déduit l’acompte. Enregistrement définitif.
          </DialogDescription>
        </DialogHeader>

        {deposit ? (
          <div className="flex flex-col items-center gap-3 py-4" data-testid="deposit-done">
            <CheckCircle2 className="h-14 w-14 text-success" />
            <p className="text-3xl font-bold tabular" data-testid="deposit-code">
              {deposit.deposit_code}
            </p>
            <p className="text-lg">
              {refund ? 'Remboursé' : 'Acompte encaissé'} :{' '}
              <strong>{formatEurCents(deposit.amount_cents)}</strong> (
              {PAYMENT_METHOD_LABELS[deposit.method]})
            </p>
            <div className="flex flex-wrap justify-center gap-2">
              <Button
                variant="secondary"
                size="touch"
                onClick={() =>
                  done &&
                  void printReport(depositReceipt(deposit, { ...printCtx(done), duplicate: true }))
                }
              >
                Réimprimer le reçu
              </Button>
              <Button
                variant="secondary"
                size="touch"
                onClick={() => done && printHtml(depositInvoiceHtml(deposit, printCtx(done)))}
                data-testid="deposit-invoice"
              >
                {refund ? 'Reçu A4' : 'Facture d’acompte A4'}
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            <div className="grid grid-cols-4 gap-2">
              {DEPOSIT_METHODS.map((m) => {
                const Icon = METHOD_ICON[m];
                return (
                  <Button
                    key={m}
                    type="button"
                    size="touch"
                    variant={method === m ? 'default' : 'secondary'}
                    aria-pressed={method === m}
                    disabled={!!toRecord || pending}
                    onClick={() => setMethod(m)}
                    data-testid={`deposit-method-${m}`}
                  >
                    <Icon className="h-5 w-5" /> {PAYMENT_METHOD_LABELS[m]}
                  </Button>
                );
              })}
            </div>
            <label className="flex flex-col gap-1.5 text-sm text-muted">
              Montant {refund ? 'remboursé' : 'de l’acompte'} (max. {formatEurCents(cap)})
              <Input
                value={input}
                onChange={(e) => setInput(e.target.value)}
                inputMode="decimal"
                placeholder="0,00"
                className="text-center text-2xl"
                disabled={!!toRecord || pending}
                data-testid="deposit-amount"
              />
            </label>
            {cents !== null && cents > cap && (
              <p className="text-sm text-warning">Montant supérieur au maximum autorisé.</p>
            )}
            {needsRef && (
              <label className="flex flex-col gap-1.5 text-sm text-muted">
                {method === 'cheque' ? 'N° de chèque / banque' : 'Référence du virement'}
                <Input
                  value={reference}
                  maxLength={120}
                  onChange={(e) => setReference(e.target.value)}
                  disabled={!!toRecord || pending}
                  data-testid="deposit-reference"
                />
              </label>
            )}
            {refund && (
              <label className="flex flex-col gap-1.5 text-sm text-muted">
                Motif du remboursement
                <Input
                  value={reason}
                  maxLength={300}
                  onChange={(e) => setReason(e.target.value)}
                  disabled={!!toRecord || pending}
                  data-testid="deposit-reason"
                />
              </label>
            )}
            {toRecord && resumed && (
              <p
                className="rounded-xl bg-warning/10 px-3 py-2 text-sm text-warning"
                data-testid="deposit-resumed"
              >
                Opération du {formatDateTime(toRecord.created_at)} sans confirmation du serveur.
                Terminez-la avant d’en saisir une autre : elle ne sera comptée qu’une fois.
              </p>
            )}
            {blocked && (
              <p className={cn('rounded-xl bg-warning/10 px-3 py-2 text-sm text-warning')}>
                {training
                  ? 'Mode formation : les acomptes sont désactivés.'
                  : offline
                    ? 'Hors ligne : un acompte ne peut être enregistré qu’en ligne.'
                    : 'Ouvrez la caisse pour encaisser un acompte.'}
              </p>
            )}
            {error && (
              <p className="text-sm text-danger" role="alert" data-testid="deposit-error">
                {error}
              </p>
            )}
            {toRecord && refused && !pending && isAdmin && (
              <div className="flex flex-col gap-2 rounded-xl border border-border p-3 text-sm">
                <p>
                  Si l’enregistrement reste impossible, vérifiez les acomptes du client
                  {toRecord.method === 'cb' ? ' et le ticket du TPE (débit à annuler)' : ''}, puis
                  abandonnez-le. L’opération et le motif restent au journal.
                </p>
                <Input
                  value={abandonReason}
                  maxLength={300}
                  onChange={(e) => setAbandonReason(e.target.value)}
                  placeholder={`Motif (${ABANDON_REASON_MIN} caractères minimum)`}
                  aria-label="Motif de l’abandon"
                  data-testid="deposit-abandon-reason"
                />
                <Button
                  variant="danger"
                  disabled={offline || abandonReason.trim().length < ABANDON_REASON_MIN}
                  onClick={() => void abandon()}
                  data-testid="deposit-abandon"
                >
                  Abandonner l’enregistrement
                </Button>
              </div>
            )}
          </div>
        )}

        <DialogFooter>
          {deposit ? (
            <Button size="touch" onClick={() => onOpenChange(false)} data-testid="deposit-close">
              Fermer
            </Button>
          ) : (
            <>
              <Button variant="ghost" onClick={() => close(false)} disabled={pending}>
                {toRecord ? 'Reprendre plus tard' : 'Annuler'}
              </Button>
              {toRecord ? (
                <Button
                  size="touch"
                  disabled={pending || blocked}
                  onClick={() => void record(toRecord)}
                  data-testid="deposit-retry"
                >
                  {pending ? <Loader2 className="h-5 w-5 animate-spin" /> : null} Réessayer
                  l’enregistrement
                </Button>
              ) : (
                <Button
                  size="touch"
                  disabled={!valid || pending || blocked}
                  onClick={submit}
                  data-testid="deposit-submit"
                >
                  {pending ? <Loader2 className="h-5 w-5 animate-spin" /> : null}
                  {refund ? 'Rembourser' : 'Encaisser'} {cents ? formatEurCents(cents) : ''}
                </Button>
              )}
            </>
          )}
        </DialogFooter>
        <CbPaymentDialog
          open={cbOpen}
          amountCents={refund ? -(cents ?? 0) : (cents ?? 0)}
          onOpenChange={(o) => !o && setCbOpen(false)}
          onApproved={onCb}
        />
      </DialogContent>
    </Dialog>
  );
}
