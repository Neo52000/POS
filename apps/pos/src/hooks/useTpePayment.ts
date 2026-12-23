import { useCallback, useEffect, useRef, useState } from 'react';
import { bridge } from '@/lib/bridge';
import type { BridgePaymentPhase, BridgePaymentResult } from '@/lib/bridge';
import { isUncertainResult, recoverPayment } from '@/lib/tpeRecovery';
import { uuidv4 } from '@/lib/uuid';
import { isTrainingActive } from '@/stores/trainingStore';

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Mode formation : TPE simulé (jamais de débit réel), mêmes phases que le pont. */
async function simulateTrainingPayment(
  amountCents: number,
  kind: 'debit' | 'credit',
  onPhase: (phase: BridgePaymentPhase) => void,
): Promise<BridgePaymentResult> {
  const started = Date.now();
  for (const phase of ['sent', 'waiting'] as const) {
    await wait(300);
    onPhase(phase);
  }
  await wait(600);
  return {
    status: 'approved',
    code: '10',
    tpe_raw: {
      AE: '10',
      CB: String(Math.abs(amountCents)),
      CD: kind === 'credit' ? '1' : '0',
      TRAINING: '1',
    },
    duration_ms: Date.now() - started,
  };
}

/** `verifying` : réponse perdue, la caisse interroge le pont sur la même transaction. */
export type TpePhase = 'idle' | 'verifying' | BridgePaymentPhase;

/** Annulation refusée ou pont muet : délai laissé au résultat avant d'interroger le pont. */
export const CANCEL_GRACE_MS = 3_000;

export interface TpePaymentState {
  phase: TpePhase;
  txnId: string | null;
  result: BridgePaymentResult | null;
  error: string | null;
  /** Issue inconnue : le client a pu être débité, vérification sur le TPE avant tout nouvel essai. */
  uncertain: boolean;
}

const INITIAL: TpePaymentState = {
  phase: 'idle',
  txnId: null,
  result: null,
  error: null,
  uncertain: false,
};

/** Paiement CB via le pont : phases (WS `/events`), annulation, résultat. */
export function useTpePayment() {
  const [state, setState] = useState<TpePaymentState>(INITIAL);
  const txnRef = useRef<string | null>(null);
  const mounted = useRef(true);
  /** Cesse d'attendre la réponse HTTP du paiement en cours et passe à la vérification. */
  const stopWaiting = useRef<(() => void) | null>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const pay = useCallback(async (amountCents: number, kind: 'debit' | 'credit' = 'debit') => {
    const txnId = uuidv4();
    txnRef.current = txnId;
    setState({ ...INITIAL, phase: 'connecting', txnId });
    if (isTrainingActive()) {
      const result = await simulateTrainingPayment(amountCents, kind, (phase) => {
        if (mounted.current && txnRef.current === txnId) setState((s) => ({ ...s, phase }));
      });
      if (mounted.current) setState({ ...INITIAL, phase: 'done', txnId, result });
      return result;
    }
    const finish = (
      result: BridgePaymentResult,
      error: string | null,
      uncertain: boolean,
    ): BridgePaymentResult => {
      if (mounted.current && txnRef.current === txnId)
        setState({ phase: 'done', txnId, result, error, uncertain });
      return result;
    };
    // Le résultat arrive par la réponse HTTP et par l'évènement WS `done` : le premier suffit.
    let onWsResult: (r: BridgePaymentResult) => void = () => undefined;
    const wsResult = new Promise<BridgePaymentResult>((resolve) => {
      onWsResult = resolve;
    });
    const unsubscribe = bridge.subscribeEvents((ev) => {
      if (ev.txn_id !== txnId) return;
      if (ev.phase === 'done') {
        if (ev.result) onWsResult(ev.result);
        return;
      }
      if (mounted.current && txnRef.current === txnId)
        setState((s) => (s.phase === 'done' ? s : { ...s, phase: ev.phase }));
    });
    const stopped = new Promise<never>((_, reject) => {
      stopWaiting.current = () => reject(new Error('Pont TPE : pas de réponse'));
    });
    try {
      const result = await Promise.race([
        bridge.pay({ txn_id: txnId, amount_cents: Math.abs(amountCents), kind }),
        wsResult,
        stopped,
      ]);
      return finish(result, null, isUncertainResult(result));
    } catch (e) {
      const message = e instanceof Error ? e.message : 'Pont TPE injoignable';
      const status = (e as { status?: number } | null)?.status;
      // 4xx : le pont a refusé la demande, rien n'est parti au TPE.
      if (status !== undefined && status < 500)
        return finish({ status: 'error', duration_ms: 0 }, message, false);
      if (mounted.current && txnRef.current === txnId)
        setState((s) => ({ ...s, phase: 'verifying' }));
      const recovered = await recoverPayment(txnId, wsResult);
      if (recovered) return finish(recovered, null, isUncertainResult(recovered));
      return finish({ status: 'error', duration_ms: 0 }, message, true);
    } finally {
      stopWaiting.current = null;
      unsubscribe();
    }
  }, []);

  /**
   * `true` : le pont a interrompu ce paiement. `false` : il a refusé ou n'a pas répondu, le débit a
   * pu aboutir ; `pay` rend alors le vrai résultat, ou une issue incertaine.
   */
  const cancel = useCallback(async () => {
    const txnId = txnRef.current;
    if (!txnId) return false;
    if (isTrainingActive()) return true;
    const release = stopWaiting.current;
    try {
      const r = await bridge.cancelPayment(txnId);
      if (r.ok) return true;
    } catch {
      // Traité comme un refus d'annulation.
    }
    setTimeout(() => release?.(), CANCEL_GRACE_MS);
    return false;
  }, []);

  const reset = useCallback(() => {
    txnRef.current = null;
    setState(INITIAL);
  }, []);

  return { ...state, pay, cancel, reset };
}
