import { useEffect, useRef, useState } from 'react';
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
import { usePrinter } from '@/hooks/usePrinter';
import { depositInvoiceHtml, depositReceipt } from '@/lib/deposits';
import { describeApiError, edge, isNetworkError } from '@/lib/edge';
import { formatEurCents } from '@/lib/format';
import { printHtml } from '@/lib/invoiceA4';
import { uuidv4 } from '@/lib/uuid';
import { cn } from '@/lib/utils';
import { useSessionStore } from '@/stores/sessionStore';
import { useTrainingStore } from '@/stores/trainingStore';
import { useUiStore } from '@/stores/uiStore';
import type { PosDeposit, RecordDepositResult } from '@/types/pos';
import { CbPaymentDialog } from './CbPaymentDialog';
import type { CbPaymentOutcome } from './CbPaymentDialog';

const METHOD_ICON: Record<DepositMethod, typeof CreditCard> = {
  cb: CreditCard,
  cash: Banknote,
  cheque: FileCheck,
  transfer: Landmark,
};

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

export interface DepositDialogProps {
  target: DepositTarget | null;
  onOpenChange: (open: boolean) => void;
}

interface PendingPayment {
  method: DepositMethod;
  amount_cents: number;
  reference: string | null;
  tpe_response?: unknown;
  manual_fallback?: boolean;
}

/**
 * Acompte (0.6.0), hors chiffre d'affaires. Versement : montant (30 % du devis proposé), moyen
 * (CB via le TPE, espèces, chèque, virement), enregistrement `pos-deposit` puis reçu imprimé.
 * La clé d'idempotence est fixée à l'ouverture : après une CB débitée, un échec réseau se
 * rattrape par « Réessayer » sans double enregistrement ni nouveau débit.
 */
export function DepositDialog({ target, onOpenChange }: DepositDialogProps) {
  const open = target !== null;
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
  /** Paiement déjà capté (CB) ou saisi, à (ré)enregistrer. */
  const [toRecord, setToRecord] = useState<PendingPayment | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<RecordDepositResult | null>(null);
  const clientId = useRef<string>(uuidv4());

  const refund = target?.kind === 'refund';
  const cap =
    target?.kind === 'refund' ? target.availableCents : (target?.quoteTotalTtcCents ?? 100_000_000);

  useEffect(() => {
    if (!target) return;
    clientId.current = uuidv4();
    const initial =
      target.kind === 'refund'
        ? target.availableCents
        : suggestedDepositCents(target.quoteTotalTtcCents ?? 0);
    setInput(initial > 0 ? (initial / 100).toFixed(2).replace('.', ',') : '');
    setMethod(target.kind === 'refund' ? 'cash' : 'cb');
    setReference('');
    setReason(target.kind === 'refund' ? 'Annulation de la commande' : '');
    setToRecord(null);
    setError(null);
    setDone(null);
    setPending(false);
    setCbOpen(false);
  }, [target]);

  const cents = input === '' ? null : parseEuroToCents(input);
  const needsRef = method === 'cheque' || method === 'transfer';
  const blocked = offline || training || !session;
  const valid =
    cents !== null &&
    cents > 0 &&
    cents <= cap &&
    (!needsRef || reference.trim().length > 0) &&
    (!refund || reason.trim().length >= 3);
  /** CB captée non enregistrée : la fenêtre ne se ferme pas. */
  const locked = !!toRecord?.tpe_response && !toRecord.manual_fallback && !done;

  const record = async (p: PendingPayment): Promise<void> => {
    if (!target || !session) return;
    setPending(true);
    setError(null);
    try {
      const r =
        target.kind === 'refund'
          ? await edge.depositRefund({
              client_deposit_id: clientId.current,
              session_id: session.id,
              deposit_id: target.depositId,
              amount_cents: p.amount_cents,
              reason: reason.trim(),
              method: p.method,
              reference: p.reference,
              tpe_response: p.tpe_response,
              manual_fallback: p.manual_fallback ?? false,
            })
          : await edge.depositRecord({
              client_deposit_id: clientId.current,
              session_id: session.id,
              customer_account_id: target.customerAccountId,
              ...(target.passageContactName
                ? { passage_contact_name: target.passageContactName }
                : {}),
              quote_id: target.quoteId,
              quote_number: target.quoteNumber,
              amount_cents: p.amount_cents,
              method: p.method,
              reference: p.reference,
              tpe_response: p.tpe_response,
              manual_fallback: p.manual_fallback ?? false,
            });
      setDone(r);
      setToRecord(null);
      void qc.invalidateQueries({ queryKey: [DEPOSITS_KEY] });
      void qc.invalidateQueries({ queryKey: ['customers', 'quotes'] });
      toast({
        title: `${refund ? 'Remboursement' : 'Acompte'} ${r.deposit.deposit_code} : ${formatEurCents(p.amount_cents)}`,
        variant: 'success',
      });
      if (p.method === 'cash') void openDrawer(refund ? 'deposit_refund' : 'deposit');
      void printReport(depositReceipt(r.deposit, printCtx(r)));
    } catch (e) {
      setError(
        isNetworkError(e) && p.tpe_response
          ? 'Réseau indisponible : la CB est débitée, réessayez l’enregistrement (sans nouveau débit).'
          : describeApiError(e),
      );
      setToRecord(p);
    } finally {
      setPending(false);
    }
  };

  const printCtx = (r: RecordDepositResult) => ({
    refundOfCode: target?.kind === 'refund' ? target.depositCode : null,
    quoteTotalTtcCents: target?.kind === 'deposit' ? target.quoteTotalTtcCents : null,
    availableCents: r.available_cents,
    sessionNumber: session?.session_number ?? null,
    operatorEmail: userEmail,
  });

  const submit = (): void => {
    if (!valid || cents === null || blocked) return;
    if (method === 'cb') {
      setCbOpen(true);
      return;
    }
    void record({ method, amount_cents: cents, reference: reference.trim() || null });
  };

  const onCb = (o: CbPaymentOutcome): void => {
    setCbOpen(false);
    void record({
      method: 'cb',
      amount_cents: Math.abs(o.amount_cents),
      reference: null,
      tpe_response: o.tpe_response,
      manual_fallback: o.manual_fallback,
    });
  };

  const close = (o: boolean): void => {
    if (o) return;
    if (pending || cbOpen) return;
    if (locked) {
      toast({
        title: 'CB déjà débitée',
        description: 'Enregistrez l’acompte (bouton Réessayer) avant de fermer.',
        variant: 'warning',
      });
      return;
    }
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
          </div>
        )}

        <DialogFooter>
          {deposit ? (
            <Button size="touch" onClick={() => onOpenChange(false)} data-testid="deposit-close">
              Fermer
            </Button>
          ) : (
            <>
              <Button variant="ghost" onClick={() => close(false)} disabled={pending || locked}>
                Annuler
              </Button>
              {toRecord ? (
                <Button
                  size="touch"
                  disabled={pending || offline}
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
