import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import {
  Banknote,
  FileText,
  GraduationCap,
  Loader2,
  LockKeyhole,
  Printer,
  Unlock,
  WifiOff,
} from 'lucide-react';
import {
  cashMovementLabel,
  cashMovementTotals,
  changeFromPayments,
  hasSettlementVariance,
  netPaymentFigures,
  normalizePaymentFigures,
  PAYMENT_METHOD_LABELS,
  isPaymentMethod,
  SETTLEMENT_CHECK_METHODS,
  settlementCheck,
  settlementCheckNote,
  settlementExpected,
  settlementOperations,
  signedMovementAmount,
} from '@pos/core';
import { parseEuroToCents } from '@pos/core';
import type { SettlementCheck } from '@pos/core';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { NumPad } from '@/components/ui/numpad';
import { CashCountGrid, cashCountTotal } from '@/components/session/CashCountGrid';
import type { CashCounts } from '@/components/session/CashCountGrid';
import { DayKpiStrip } from '@/components/kpi/DayKpiStrip';
import { CashMovementDialog } from '@/components/session/CashMovementDialog';
import {
  EMPTY_SETTLEMENT_DECLARED,
  SETTLEMENT_DECLARED_LABEL,
  SettlementCheckPanel,
} from '@/components/session/SettlementCheckPanel';
import type { SettlementDeclared } from '@/components/session/SettlementCheckPanel';
import { ReportPreview } from '@/components/ticket/ReportPreview';
import { useSessionCashMovements } from '@/hooks/useCashMovements';
import { useSessionDeposits } from '@/hooks/useDeposits';
import {
  useSessionPaymentAmountCorrections,
  useSessionPaymentCorrections,
  useSessionSettlementAdditions,
} from '@/hooks/usePaymentCorrections';
import { usePrinter } from '@/hooks/usePrinter';
import { updateCachedSession, useSession } from '@/hooks/useSession';
import { useOfflineQueue } from '@/hooks/useOfflineQueue';
import { useSessionSettlements } from '@/hooks/useSessionSettlements';
import { useTodayTickets } from '@/hooks/useTodayTickets';
import { describeApiError } from '@/lib/edge';
import { useSessionStale } from '@/lib/sessionStale';
import { formatDateTime, formatEurCents, formatTime, formatVatRate } from '@/lib/format';
import { replayQueue } from '@/lib/offlineQueue';
import { closingReport } from '@/lib/reports';
import { rpc } from '@/lib/supabase';
import { cn } from '@/lib/utils';
import { useCartStore } from '@/stores/cartStore';
import { draftCapturedCents, useCheckoutDraftStore } from '@/stores/checkoutDraftStore';
import { useParkedStore } from '@/stores/parkedStore';
import { useSessionStore } from '@/stores/sessionStore';
import { useTrainingStore } from '@/stores/trainingStore';
import { useUiStore } from '@/stores/uiStore';
import type { CloseSessionResult, PosClosing, PosRegister, PosSession } from '@/types/pos';

const paymentLabel = (method: string): string =>
  isPaymentMethod(method) ? PAYMENT_METHOD_LABELS[method] : method;

/** Règlements d'une clôture, espèces nettes du rendu monnaie (comme sur le rapport Z). */
function closingNetPayments(closing: PosClosing) {
  const payments = normalizePaymentFigures(closing.payments_breakdown);
  return netPaymentFigures(payments, changeFromPayments(payments, Number(closing.total_ttc_cents)));
}

/** Longueur minimale du motif d'un écart carte ou chèques conservé à la clôture. */
const SETTLEMENT_REASON_MIN = 3;

/** Mode formation : ouverture et clôture de session (actes fiscaux réels) indisponibles. */
function TrainingNotice() {
  return (
    <p
      className="flex items-center gap-2 rounded-xl bg-warning/10 px-3 py-2 text-sm text-warning"
      data-testid="closing-training-blocked"
    >
      <GraduationCap className="h-4 w-4 shrink-0" /> Mode formation : ouverture et clôture de caisse
      sont désactivées (aucune vente de formation n’est enregistrée). Quittez la formation pour
      clôturer.
    </p>
  );
}

function OfflineNotice({ action }: { action: string }) {
  return (
    <p
      className="flex items-center gap-2 rounded-xl bg-danger/10 px-3 py-2 text-sm text-danger"
      data-testid="closing-offline"
    >
      <WifiOff className="h-4 w-4 shrink-0" /> Hors ligne : {action.charAt(0).toLowerCase()}
      {action.slice(1)} est impossible sans connexion au serveur.
    </p>
  );
}

function OpenSession({ register }: { register: PosRegister }) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const setSession = useSessionStore((s) => s.setSession);
  const toast = useUiStore((s) => s.toast);
  const [input, setInput] = useState('');
  const [pending, setPending] = useState(false);
  const offline = useUiStore((s) => s.connectivity === 'offline');
  const training = useTrainingStore((s) => s.active);
  const cents = input === '' ? 0 : parseEuroToCents(input);

  const open = async (): Promise<void> => {
    if (cents === null) return;
    setPending(true);
    try {
      const session = await rpc<PosSession>('pos_open_session', {
        p_register_id: register.id,
        p_opening_float_cents: cents,
      });
      setSession(session);
      updateCachedSession(session);
      await qc.invalidateQueries({ queryKey: ['session'] });
      toast({ title: `Session n°${session.session_number} ouverte`, variant: 'success' });
      // Ventes hors ligne en attente d'une session ouverte (SESSION_NOT_OPEN) : rejeu immédiat.
      useUiStore.getState().setReplayBlock(null);
      void replayQueue();
      navigate('/', { replace: true });
    } catch (e) {
      toast({ title: 'Ouverture impossible', description: describeApiError(e), variant: 'danger' });
    } finally {
      setPending(false);
    }
  };

  return (
    <div
      className="mx-auto flex w-full max-w-lg flex-col gap-5 rounded-3xl border border-border bg-surface p-8"
      data-testid="open-session"
    >
      <div>
        <h2 className="text-2xl font-semibold">Ouvrir la caisse {register.code}</h2>
        <p className="text-sm text-muted">
          Saisissez le fond de caisse (espèces présentes dans le tiroir).
        </p>
      </div>
      <div className="rounded-2xl border border-border bg-bg p-4 text-center">
        <p className="text-sm text-muted">Fond de caisse</p>
        <p className="text-5xl font-bold tabular" data-testid="opening-float">
          {cents === null ? '—' : formatEurCents(cents)}
        </p>
      </div>
      <Input
        value={input}
        onChange={(e) => setInput(e.target.value)}
        inputMode="decimal"
        data-no-vk=""
        placeholder="0,00"
        className="text-center text-2xl"
        aria-label="Fond de caisse en euros"
        data-testid="opening-float-input"
      />
      <NumPad
        decimal
        onDigit={(d) => setInput((p) => (d === ',' && p.includes(',') ? p : p + d))}
        onBackspace={() => setInput((p) => p.slice(0, -1))}
      />
      {offline && <OfflineNotice action="L’ouverture de session" />}
      {training && <TrainingNotice />}
      <Button
        size="pay"
        disabled={cents === null || pending || offline || training}
        onClick={() => void open()}
        data-testid="open-session-button"
      >
        {pending ? <Loader2 className="h-6 w-6 animate-spin" /> : <Unlock className="h-6 w-6" />}{' '}
        Ouvrir la session
      </Button>
    </div>
  );
}

/** Résultat de la clôture : récapitulatif, rapport Z1 imprimé automatiquement une fois. */
function ClosingResult({
  result,
  register,
  onPrint,
}: {
  result: CloseSessionResult;
  register: PosRegister | null;
  onPrint: (report: ReturnType<typeof closingReport>) => Promise<boolean>;
}) {
  const closed = result.session;
  const closing = result.closing;
  const movements = useSessionCashMovements(closed.id);
  const deposits = useSessionDeposits(closed.id);
  const corrections = useSessionPaymentCorrections(closed.id);
  const amountCorrections = useSessionPaymentAmountCorrections(closed.id);
  const additions = useSessionSettlementAdditions(closed.id);
  // Z1 imprimé une fois les mouvements d'espèces lus (section « Mouvements d'espèces »).
  const report = useMemo(
    () =>
      closing &&
      !movements.isLoading &&
      !deposits.isLoading &&
      !corrections.isLoading &&
      !amountCorrections.isLoading &&
      !additions.isLoading
        ? closingReport(closing, {
            registerCode: register?.code ?? '',
            session: closed,
            movements: movements.data ?? [],
            deposits: deposits.data ?? [],
            corrections: corrections.data ?? [],
            amountCorrections: amountCorrections.data ?? [],
            additions: additions.data ?? [],
          })
        : null,
    [
      closing,
      closed,
      register,
      movements.isLoading,
      movements.data,
      deposits.isLoading,
      deposits.data,
      corrections.isLoading,
      corrections.data,
      amountCorrections.isLoading,
      amountCorrections.data,
      additions.isLoading,
      additions.data,
    ],
  );
  const printed = useRef(false);
  useEffect(() => {
    if (!report || printed.current) return;
    printed.current = true;
    void onPrint(report);
  }, [report, onPrint]);
  const variance = closed.variance_cents ?? 0;
  return (
    <div
      className="mx-auto grid w-full max-w-5xl grid-cols-[1fr_400px] gap-6"
      data-testid="closing-result"
    >
      <div className="flex flex-col gap-4 rounded-3xl border border-border bg-surface p-6">
        <h2 className="text-2xl font-semibold">Clôture Z1 · session n°{closed.session_number}</h2>
        <dl className="grid grid-cols-2 gap-x-6 gap-y-2 text-base">
          <dt className="text-muted">Ouverte le</dt>
          <dd>{formatDateTime(closed.opened_at)}</dd>
          <dt className="text-muted">Fermée le</dt>
          <dd>{closed.closed_at ? formatDateTime(closed.closed_at) : '—'}</dd>
          <dt className="text-muted">Fond de caisse</dt>
          <dd className="tabular">{formatEurCents(closed.opening_float_cents)}</dd>
          <dt className="text-muted">Espèces attendues</dt>
          <dd className="tabular">{formatEurCents(closed.expected_cash_cents ?? 0)}</dd>
          <dt className="text-muted">Espèces comptées</dt>
          <dd className="tabular">{formatEurCents(closed.counted_cash_cents ?? 0)}</dd>
          <dt className="text-muted">Écart</dt>
          <dd
            className={cn(
              'font-semibold tabular',
              variance === 0 ? 'text-success' : 'text-warning',
            )}
            data-testid="variance"
          >
            {formatEurCents(variance)}
          </dd>
        </dl>
        {closed.notes && (
          <p className="rounded-xl bg-bg px-3 py-2 text-sm text-muted" data-testid="closing-notes">
            {closed.notes}
          </p>
        )}
        {closing && (
          <>
            <div className="border-t border-border pt-3">
              <p className="mb-2 text-xs uppercase tracking-wide text-muted">Ventes</p>
              <dl className="grid grid-cols-2 gap-x-6 gap-y-1 text-base">
                <dt className="text-muted">Tickets</dt>
                <dd>
                  {closing.txn_count} ({closing.first_ticket_number ?? '-'} →{' '}
                  {closing.last_ticket_number ?? '-'})
                </dd>
                <dt className="text-muted">Total HT</dt>
                <dd className="tabular">{formatEurCents(closing.total_ht_cents)}</dd>
                {(closing.vat_breakdown ?? []).map((v) => (
                  <div key={v.rate} className="contents">
                    <dt className="text-muted">TVA {formatVatRate(v.rate)}</dt>
                    <dd className="tabular">{formatEurCents(v.vat_cents)}</dd>
                  </div>
                ))}
                <dt className="text-muted">Total TTC</dt>
                <dd className="text-xl font-semibold tabular">
                  {formatEurCents(closing.total_ttc_cents)}
                </dd>
                <dt className="text-muted">Remboursements</dt>
                <dd className="tabular">{formatEurCents(closing.refunds_ttc_cents)}</dd>
                <dt className="text-muted">Total perpétuel</dt>
                <dd className="tabular">{formatEurCents(closing.grand_total_perpetual_cents)}</dd>
              </dl>
            </div>
            <div className="border-t border-border pt-3">
              <p className="mb-2 text-xs uppercase tracking-wide text-muted">Moyens de paiement</p>
              <dl className="grid grid-cols-2 gap-x-6 gap-y-1 text-base">
                {closingNetPayments(closing).map((p) => (
                  <div key={p.method} className="contents">
                    <dt className="text-muted">{paymentLabel(p.method)}</dt>
                    <dd className="tabular">{formatEurCents(p.amount_cents)}</dd>
                  </div>
                ))}
              </dl>
            </div>
          </>
        )}
        <div className="mt-auto flex gap-3">
          {report && (
            <Button size="touch" onClick={() => void onPrint(report)} data-testid="print-z">
              <Printer className="h-5 w-5" /> Réimprimer le Z1
            </Button>
          )}
          <Button asChild variant="secondary" size="touch">
            <Link to="/reports?tab=z1">Voir les rapports</Link>
          </Button>
        </div>
      </div>
      <div className="overflow-y-auto">{report && <ReportPreview report={report} />}</div>
    </div>
  );
}

/** Mouvements d'espèces de la session (0.5.0) : liste, totaux, saisie. */
function CashMovementsPanel({
  session,
  disabled,
  disabledReason,
}: {
  session: PosSession;
  disabled: boolean;
  disabledReason: string | null;
}) {
  const [open, setOpen] = useState(false);
  const movements = useSessionCashMovements(session.id);
  const list = movements.data ?? [];
  const totals = cashMovementTotals(list);
  return (
    <section
      className="flex flex-col gap-3 rounded-2xl border border-border bg-bg p-4"
      data-testid="cash-movements"
    >
      <div className="flex items-center justify-between gap-3">
        <div>
          <h3 className="text-lg font-semibold">Mouvements d’espèces</h3>
          <p className="text-sm text-muted">
            Remises en banque, retraits, apports : inclus dans les espèces attendues du Z.
          </p>
        </div>
        <Button
          variant="secondary"
          size="touch"
          onClick={() => setOpen(true)}
          disabled={disabled}
          title={disabledReason ?? undefined}
          data-testid="cash-movement-button"
        >
          <Banknote className="h-5 w-5" /> Nouveau mouvement
        </Button>
      </div>
      {movements.isError && (
        <p className="text-sm text-danger">Mouvements illisibles : {String(movements.error)}</p>
      )}
      {list.length > 0 && (
        <>
          <ul className="divide-y divide-border rounded-xl border border-border bg-surface">
            {list.map((m) => (
              <li
                key={m.id}
                className="flex items-center justify-between gap-3 px-3 py-2 text-sm"
                data-testid="cash-movement-row"
              >
                <span className="min-w-0">
                  <span className="font-medium">
                    {formatTime(m.created_at)} · {cashMovementLabel(m.kind)}
                  </span>
                  <span className="text-muted">
                    {' '}
                    — {m.reason}
                    {m.reference ? ` · réf. ${m.reference}` : ''}
                  </span>
                </span>
                <span className="font-semibold tabular">{signedMovementAmount(m)}</span>
              </li>
            ))}
          </ul>
          <p className="text-right text-sm text-muted" data-testid="cash-movements-total">
            Apports {formatEurCents(totals.in_cents)} · Sorties {formatEurCents(-totals.out_cents)}{' '}
            · Solde <span className="font-semibold">{formatEurCents(totals.net_cents)}</span>
          </p>
        </>
      )}
      <CashMovementDialog session={session} open={open} onOpenChange={setOpen} />
    </section>
  );
}

function CloseSession({
  session,
  onClosed,
}: {
  session: PosSession;
  onClosed: (result: CloseSessionResult) => void;
}) {
  const qc = useQueryClient();
  const setSession = useSessionStore((s) => s.setSession);
  const toast = useUiStore((s) => s.toast);
  const training = useTrainingStore((s) => s.active);
  const tickets = useTodayTickets();
  const cartLines = useCartStore((s) => s.lines.length);
  const [counts, setCounts] = useState<CashCounts>({});
  const [notes, setNotes] = useState('');
  const [pending, setPending] = useState(false);
  const counted = useMemo(() => cashCountTotal(counts), [counts]);
  const offline = useUiStore((s) => s.connectivity === 'offline');
  const { stats } = useOfflineQueue();
  // 0.4.0 lot 2 : une session périmée (ouverte un jour précédent) ne peut plus rien recevoir
  // (SESSION_STALE). Les ventes hors ligne en attente et un encaissement interrompu ne bloquent
  // donc pas son Z : ils rejoindront la session suivante (rattachement). Les échecs bloquent.
  const stale = useSessionStale();
  const queueBlocks = (stale ? 0 : stats.pending) > 0 || stats.failed > 0;
  // Encaissement interrompu : de l'argent a pu être perçu (CB débitée, espèces au tiroir) sans
  // ticket. Le Z le figerait dans la mauvaise période et fausserait l'écart de caisse.
  const draft = useCheckoutDraftStore((s) => s.draft);
  const draftCaptured = draftCapturedCents(draft);
  const draftBlocks = draft !== null && !stale;
  // Tickets en attente : sans valeur fiscale, ils survivent au Z (simple avertissement).
  const parked = useParkedStore((s) => s.parked);
  const parkedTotal = parked.reduce((sum, p) => sum + p.total_ttc_cents, 0);

  const todaySales = (tickets.data ?? []).filter((t) => t.session_id === session.id);
  const todayTotal = todaySales.reduce((s, t) => s + Number(t.total_ttc_cents), 0);

  // Contrôle carte et chèques : ce que la caisse a enregistré contre ce que la banque encaissera
  // (télécollecte du TPE, chèques du tiroir), tant qu'un ticket manquant peut encore être saisi.
  const settlements = useSessionSettlements(session.id);
  const sessionDeposits = useSessionDeposits(session.id);
  const corrections = useSessionPaymentCorrections(session.id);
  const amountCorrections = useSessionPaymentAmountCorrections(session.id);
  const additions = useSessionSettlementAdditions(session.id);
  const [declared, setDeclared] = useState<SettlementDeclared>(EMPTY_SETTLEMENT_DECLARED);
  const [settlementReason, setSettlementReason] = useState('');
  const settlementUnavailable =
    settlements.isError ||
    sessionDeposits.isError ||
    corrections.isError ||
    amountCorrections.isError ||
    additions.isError;
  const operations = useMemo(
    () =>
      settlements.data &&
      sessionDeposits.data &&
      corrections.data &&
      amountCorrections.data &&
      additions.data
        ? settlementOperations(
            settlements.data,
            corrections.data,
            sessionDeposits.data,
            amountCorrections.data,
            additions.data,
          )
        : null,
    [
      settlements.data,
      sessionDeposits.data,
      corrections.data,
      amountCorrections.data,
      additions.data,
    ],
  );
  const expectedSettlements = useMemo(
    () => (operations ? settlementExpected(operations) : null),
    [operations],
  );
  const settlementChecks = useMemo<Array<SettlementCheck | null>>(
    () =>
      SETTLEMENT_CHECK_METHODS.map((method) => {
        if (!expectedSettlements || declared[method].trim() === '') return null;
        const cents = parseEuroToCents(declared[method]);
        return cents === null ? null : settlementCheck(expectedSettlements[method], cents);
      }),
    [expectedSettlements, declared],
  );
  const doneChecks = settlementChecks.filter((c): c is SettlementCheck => c !== null);
  const settlementIncomplete = doneChecks.length < SETTLEMENT_CHECK_METHODS.length;
  const settlementReasonMissing =
    hasSettlementVariance(doneChecks) && settlementReason.trim().length < SETTLEMENT_REASON_MIN;
  // Règlements illisibles : le contrôle est signalé dans les notes mais ne bloque pas le Z.
  const settlementBlocks =
    !settlementUnavailable && (settlementIncomplete || settlementReasonMissing);
  // Ce qui manque au contrôle, affiché au-dessus du bouton : un bouton grisé sans explication
  // laisse l'opérateur sans issue (le contrôle est plus haut dans la page).
  const settlementTodo: string[] = [];
  if (settlementBlocks) {
    if (!expectedSettlements) settlementTodo.push('Lecture des règlements de la session en cours.');
    else {
      SETTLEMENT_CHECK_METHODS.forEach((method, i) => {
        if (settlementChecks[i]) return;
        settlementTodo.push(
          declared[method].trim() === ''
            ? `${SETTLEMENT_DECLARED_LABEL[method]} à saisir (0 s’il n’y en a pas).`
            : `${SETTLEMENT_DECLARED_LABEL[method]} : montant invalide, format attendu 123,45.`,
        );
      });
      if (settlementReasonMissing) {
        settlementTodo.push(
          `Motif de l’écart à saisir (${SETTLEMENT_REASON_MIN} caractères au moins).`,
        );
      }
    }
  }

  const close = async (): Promise<void> => {
    setPending(true);
    try {
      const r = await rpc<CloseSessionResult>('pos_close_session', {
        p_session_id: session.id,
        p_counted_cash_cents: counted,
        p_notes:
          [
            notes.trim(),
            settlementUnavailable
              ? 'Contrôle règlements impossible (règlements de la session illisibles)'
              : settlementCheckNote(doneChecks, settlementReason),
          ]
            .filter(Boolean)
            .join(' | ') || null,
      });
      // Résultat remonté à la page avant `setSession(null)` : ce composant est alors démonté.
      onClosed(r);
      setSession(null);
      updateCachedSession(null);
      await qc.invalidateQueries({ queryKey: ['session'] });
      void qc.invalidateQueries({ queryKey: ['closings'] });
      toast({ title: 'Session clôturée', variant: 'success' });
    } catch (e) {
      toast({ title: 'Clôture impossible', description: describeApiError(e), variant: 'danger' });
    } finally {
      setPending(false);
    }
  };

  return (
    <div
      className="mx-auto flex w-full max-w-4xl flex-col gap-5 rounded-3xl border border-border bg-surface p-6"
      data-testid="close-session"
    >
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-2xl font-semibold">Clôturer la session n°{session.session_number}</h2>
          <p className="text-sm text-muted">
            Ouverte le {formatDateTime(session.opened_at)} · fond de caisse{' '}
            {formatEurCents(session.opening_float_cents)} · {todaySales.length} ticket(s)
            aujourd’hui ({formatEurCents(todayTotal)})
          </p>
        </div>
        <Button asChild variant="secondary" size="touch">
          <Link to="/reports?tab=x" data-testid="closing-x-link">
            <FileText className="h-5 w-5" /> Lecture X
          </Link>
        </Button>
        <div className="rounded-2xl border border-border bg-bg px-5 py-3 text-right">
          <p className="text-xs uppercase tracking-wide text-muted">Espèces comptées</p>
          <p className="text-4xl font-bold tabular" data-testid="counted-cash">
            {formatEurCents(counted)}
          </p>
        </div>
      </div>
      <DayKpiStrip tickets={todaySales} />
      {stale && (
        <p
          className="rounded-xl bg-danger/10 px-3 py-2 text-sm text-danger"
          role="alert"
          data-testid="closing-stale"
        >
          Clôture Z de la veille obligatoire : cette session a été ouverte un jour précédent. Aucune
          vente n’est possible avant sa clôture.
          {stats.pending > 0
            ? ` ${stats.pending} vente(s) hors ligne en attente seront rattachées à la session suivante.`
            : ''}
          {draft ? ' L’encaissement interrompu sera repris dans la session suivante.' : ''}
        </p>
      )}
      {draftBlocks && (
        <p
          className="rounded-xl bg-danger/10 px-3 py-2 text-sm text-danger"
          role="alert"
          data-testid="closing-draft-blocked"
        >
          Encaissement interrompu
          {draftCaptured > 0 ? ` (CB déjà débitée : ${formatEurCents(draftCaptured)})` : ''}
          {draft.session_id && draft.session_id !== session.id
            ? ', commencé dans une session précédente'
            : ''}{' '}
          : reprenez-le ou abandonnez-le avant de clôturer.{' '}
          <Link to="/" className="underline">
            Aller à la vente
          </Link>
        </p>
      )}
      {parked.length > 0 && (
        <p
          className="rounded-xl bg-warning/10 px-3 py-2 text-sm text-warning"
          data-testid="closing-parked-warning"
        >
          {parked.length} ticket(s) en attente ({formatEurCents(parkedTotal)}) : ils resteront en
          attente après la clôture.
        </p>
      )}
      {cartLines > 0 && (
        <p
          className="rounded-xl bg-warning/10 px-3 py-2 text-sm text-warning"
          data-testid="closing-cart-blocked"
        >
          Le panier en cours contient {cartLines} ligne(s) : videz-le ou encaissez avant de
          clôturer.
        </p>
      )}
      {offline && <OfflineNotice action="La clôture (Z)" />}
      {training && <TrainingNotice />}
      {queueBlocks && (
        <p
          className="rounded-xl bg-warning/10 px-3 py-2 text-sm text-warning"
          data-testid="closing-queue-blocked"
        >
          {stats.pending} vente(s) hors ligne en attente
          {stats.failed ? ` et ${stats.failed} en échec` : ''} : synchronisez-les avant de clôturer.{' '}
          <Link to="/offline" className="underline">
            Voir la file hors ligne
          </Link>
        </p>
      )}
      <CashMovementsPanel
        session={session}
        disabled={offline || training}
        disabledReason={
          offline
            ? 'Hors ligne : mouvement impossible sans le serveur'
            : training
              ? 'Mode formation : aucun mouvement enregistré'
              : null
        }
      />
      <SettlementCheckPanel
        expected={expectedSettlements}
        loading={!settlementUnavailable && !expectedSettlements}
        unavailable={settlementUnavailable}
        declared={declared}
        onDeclaredChange={setDeclared}
        checks={settlementChecks}
        reason={settlementReason}
        onReasonChange={setSettlementReason}
        stale={stale}
        sessionId={session.id}
        operations={operations ?? []}
        parkedTotals={parked.map((p) => p.total_ttc_cents)}
        correctDisabledReason={
          offline
            ? 'Hors ligne : correction impossible sans le serveur'
            : training
              ? 'Mode formation : aucune correction enregistrée'
              : null
        }
      />
      <CashCountGrid counts={counts} onChange={setCounts} />
      <label className="flex flex-col gap-1.5 text-sm text-muted">
        Notes (optionnel)
        <Input
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          placeholder="Remarques sur la journée…"
        />
      </label>
      <p className="text-sm text-muted">
        L’écart (comptage − attendu) est calculé par le serveur à la clôture.
      </p>
      {settlementTodo.length > 0 && (
        <div
          className="rounded-xl bg-warning/10 px-3 py-2 text-sm text-warning"
          role="status"
          data-testid="closing-settlement-blocked"
        >
          <p className="font-semibold">Clôture bloquée par le contrôle carte et chèques :</p>
          <ul className="list-disc pl-5">
            {settlementTodo.map((t) => (
              <li key={t}>{t}</li>
            ))}
          </ul>
          {expectedSettlements && (
            <button
              type="button"
              className="mt-1 min-h-11 underline"
              onClick={() =>
                document
                  .querySelector('[data-testid="settlement-check"]')
                  ?.scrollIntoView({ block: 'center' })
              }
            >
              Aller au contrôle carte et chèques
            </button>
          )}
        </div>
      )}
      <Button
        variant="danger"
        size="pay"
        disabled={
          pending ||
          cartLines > 0 ||
          offline ||
          queueBlocks ||
          draftBlocks ||
          training ||
          settlementBlocks
        }
        onClick={() => void close()}
        data-testid="close-session-button"
      >
        {pending ? (
          <Loader2 className="h-6 w-6 animate-spin" />
        ) : (
          <LockKeyhole className="h-6 w-6" />
        )}{' '}
        Clôturer la caisse
      </Button>
    </div>
  );
}

/** Ouverture (fond de caisse) ou fermeture (comptage, Z) de la session. */
export function ClosingPage() {
  const { printReport } = usePrinter();
  const [closed, setClosed] = useState<CloseSessionResult | null>(null);
  const sessionQuery = useSession();
  const session = useSessionStore((s) => s.session);
  const register = useSessionStore((s) => s.register);

  return (
    <div className="h-full overflow-y-auto p-6" data-testid="closing-page">
      {sessionQuery.isLoading && (
        <div className="flex justify-center py-10 text-muted">
          <Loader2 className="h-6 w-6 animate-spin" />
        </div>
      )}
      {sessionQuery.isError && (
        <p className="text-center text-danger">{describeApiError(sessionQuery.error)}</p>
      )}
      {sessionQuery.isSuccess && !register && (
        <p className="text-center text-warning">
          Aucune caisse active (`pos_registers`). Contactez l’administrateur.
        </p>
      )}
      {closed ? (
        <div className="flex flex-col gap-4">
          <ClosingResult result={closed} register={register} onPrint={printReport} />
          <div className="mx-auto">
            <Button
              variant="secondary"
              size="touch"
              onClick={() => setClosed(null)}
              data-testid="closing-result-done"
            >
              <Unlock className="h-5 w-5" /> Ouvrir une nouvelle session
            </Button>
          </div>
        </div>
      ) : (
        <>
          {register && !session && <OpenSession register={register} />}
          {register && session && <CloseSession session={session} onClosed={setClosed} />}
        </>
      )}
    </div>
  );
}
