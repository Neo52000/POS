import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import type * as BridgeModule from '@/lib/bridge';

vi.mock('@/lib/supabase', () => ({ getAccessToken: vi.fn(async () => 'jwt') }));

const mocks = vi.hoisted(() => ({
  pay: vi.fn(),
  paymentStatus: vi.fn(),
  cancelPayment: vi.fn(),
  listeners: new Set<(ev: unknown) => void>(),
}));
vi.mock('@/lib/bridge', async (original) => ({
  ...(await original<typeof BridgeModule>()),
  bridge: {
    pay: mocks.pay,
    paymentStatus: mocks.paymentStatus,
    cancelPayment: mocks.cancelPayment,
    subscribeEvents: (cb: (ev: unknown) => void) => {
      mocks.listeners.add(cb);
      return () => mocks.listeners.delete(cb);
    },
  },
}));

import {
  BRIDGE_MAX_PAYMENT_MS,
  BridgeError,
  PAYMENT_MARGIN_MS,
  createBridgeClient,
} from '@/lib/bridge';
import type { BridgePaymentResult } from '@/lib/bridge';
import { useTpePayment } from '@/hooks/useTpePayment';
import { isUncertainResult } from '@/lib/tpeRecovery';

const APPROVED: BridgePaymentResult = { status: 'approved', code: '0', duration_ms: 130_000 };
const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  mocks.pay.mockReset();
  mocks.paymentStatus.mockReset();
  mocks.cancelPayment.mockReset();
  mocks.listeners.clear();
});

describe('client du pont : délai de paiement', () => {
  /** Durée au bout de laquelle la caisse abandonne un paiement sans réponse. */
  async function giveUpAfter(health: unknown): Promise<number> {
    const start = Date.now();
    let gaveUp = 0;
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
      if (String(url).endsWith('/health')) return Promise.resolve(json(health));
      return new Promise((_, reject) =>
        init.signal!.addEventListener('abort', () => {
          gaveUp = Date.now() - start;
          reject(new DOMException('aborted', 'AbortError'));
        }),
      );
    });
    const client = createBridgeClient(() => ({ url: 'http://bridge.test', token: 't' }));
    await client.health();
    const p = client.pay({ txn_id: 'x', amount_cents: 100, kind: 'debit' }).catch(() => null);
    await vi.advanceTimersByTimeAsync(BRIDGE_MAX_PAYMENT_MS + PAYMENT_MARGIN_MS);
    await p;
    return gaveUp;
  }

  it('attend plus longtemps que la durée annoncée par le pont', async () => {
    expect(await giveUpAfter({ tpe: { reachable: true, timeout_ms: 305_000 } })).toBe(
      305_000 + PAYMENT_MARGIN_MS,
    );
  });

  it('pont antérieur à 0.2.2 : attend le maximum configurable', async () => {
    expect(await giveUpAfter({ tpe: { reachable: true } })).toBe(
      BRIDGE_MAX_PAYMENT_MS + PAYMENT_MARGIN_MS,
    );
  });

  it('paymentStatus : 404 = null, message d’erreur du pont lisible', async () => {
    vi.stubGlobal('fetch', async () => json({ error: { code: 'TXN_UNKNOWN', message: 'x' } }, 404));
    const client = createBridgeClient(() => ({ url: 'http://bridge.test', token: 't' }));
    expect(await client.paymentStatus('x')).toBeNull();
    vi.stubGlobal('fetch', async () => json({ error: { code: 'E', message: 'TPE occupé' } }, 400));
    await expect(client.cancelPayment('x')).rejects.toThrow('TPE occupé');
  });
});

describe('useTpePayment : réponse perdue', () => {
  const lost = () => new BridgeError('Pont TPE injoignable');

  it('retrouve l’accord de la même transaction sans relancer de débit', async () => {
    mocks.pay.mockRejectedValue(lost());
    mocks.paymentStatus
      .mockResolvedValueOnce({ state: 'pending' })
      .mockResolvedValue({ state: 'done', result: APPROVED });
    const { result } = renderHook(() => useTpePayment());
    let r: BridgePaymentResult | undefined;
    await act(async () => {
      const p = result.current.pay(100).then((v) => (r = v));
      await vi.advanceTimersByTimeAsync(10_000);
      await p;
    });
    expect(r).toEqual(APPROVED);
    expect(mocks.pay).toHaveBeenCalledTimes(1);
    expect(mocks.paymentStatus).toHaveBeenCalledWith(mocks.pay.mock.calls[0]![0].txn_id);
    expect(result.current.uncertain).toBe(false);
  });

  it('accepte le résultat reçu par WebSocket', async () => {
    mocks.pay.mockReturnValue(new Promise(() => undefined));
    const { result } = renderHook(() => useTpePayment());
    let r: BridgePaymentResult | undefined;
    await act(async () => {
      const p = result.current.pay(100).then((v) => (r = v));
      const txn_id = mocks.pay.mock.calls[0]![0].txn_id;
      for (const cb of [...mocks.listeners])
        cb({ type: 'payment', txn_id, phase: 'done', result: APPROVED });
      await p;
    });
    expect(r).toEqual(APPROVED);
  });

  it('issue introuvable : incertaine ; refus 4xx du pont : échec certain', async () => {
    mocks.pay.mockRejectedValueOnce(lost());
    mocks.paymentStatus.mockResolvedValue(null);
    const { result } = renderHook(() => useTpePayment());
    await act(async () => {
      const p = result.current.pay(100);
      await vi.advanceTimersByTimeAsync(20_000);
      await p;
    });
    expect(result.current).toMatchObject({ phase: 'done', uncertain: true });

    mocks.pay.mockRejectedValueOnce(new BridgeError('Token invalide', 401));
    await act(async () => void (await result.current.pay(100)));
    expect(result.current).toMatchObject({ phase: 'done', uncertain: false });
  });

  it('annulation refusée : rend l’accord réellement obtenu', async () => {
    mocks.pay.mockReturnValue(new Promise(() => undefined));
    mocks.cancelPayment.mockRejectedValue(new BridgeError('trop tard', 409));
    mocks.paymentStatus.mockResolvedValue({ state: 'done', result: APPROVED });
    const { result } = renderHook(() => useTpePayment());
    let r: BridgePaymentResult | undefined;
    await act(async () => {
      const p = result.current.pay(100).then((v) => (r = v));
      expect(await result.current.cancel()).toBe(false);
      await vi.advanceTimersByTimeAsync(5_000);
      await p;
    });
    expect(r).toEqual(APPROVED);
  });

  it('seuls un refus et une connexion impossible excluent un débit', () => {
    const e = (status: BridgePaymentResult['status'], code?: string) =>
      isUncertainResult({ status, code, duration_ms: 1 });
    expect(e('timeout', 'TIMEOUT')).toBe(true);
    expect(e('error', 'NO_RESPONSE')).toBe(true);
    expect(e('error', 'ECONNREFUSED')).toBe(false);
    expect(e('declined', '7')).toBe(false);
    expect(e('busy')).toBe(false);
  });
});
