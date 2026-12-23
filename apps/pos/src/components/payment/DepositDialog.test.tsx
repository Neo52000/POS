import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type * as EdgeModule from '@/lib/edge';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ApiError } from '@/lib/apiError';

const { depositRecord } = vi.hoisted(() => ({ depositRecord: vi.fn() }));
vi.mock('@/lib/supabase', () => ({
  supabase: { rpc: vi.fn(async () => ({ data: 1, error: null })) },
  getAccessToken: vi.fn(async () => 'jwt'),
}));
vi.mock('@/lib/edge', async (original) => ({
  ...(await original<typeof EdgeModule>()),
  edge: { depositRecord },
}));
vi.mock('@/hooks/usePrinter', () => ({
  usePrinter: () => ({ printReport: vi.fn(), openDrawer: vi.fn() }),
}));

import { DepositDialog } from './DepositDialog';
import { isDefiniteDepositRefusal, usePendingDepositStore } from '@/stores/pendingDepositStore';
import type { DepositTarget } from '@/stores/pendingDepositStore';
import { useSessionStore } from '@/stores/sessionStore';

const target = (quoteId: string): DepositTarget => ({
  kind: 'deposit',
  customerAccountId: 'c1',
  customerName: 'Mairie',
  quoteId,
  quoteNumber: quoteId,
  quoteTotalTtcCents: 10_000,
});

function open(quoteId = 'DV-1') {
  cleanup();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <DepositDialog target={target(quoteId)} onOpenChange={vi.fn()} />
    </QueryClientProvider>,
  );
}
const submitCash = () => {
  fireEvent.click(screen.getByTestId('deposit-method-cash'));
  fireEvent.click(screen.getByTestId('deposit-submit'));
};
const ids = () => depositRecord.mock.calls.map((c) => c[0].client_deposit_id);

beforeEach(() => {
  depositRecord.mockReset();
  usePendingDepositStore.setState({ pending: null });
  useSessionStore.setState({ session: { id: 's1', session_number: 1 } as never });
});

describe('DepositDialog : idempotence', () => {
  it('réponse perdue : la réouverture, même sur un autre devis, rejoue la même opération', async () => {
    depositRecord.mockRejectedValue(new ApiError('NETWORK'));
    open('DV-1');
    submitCash();
    await screen.findByTestId('deposit-error');
    expect(localStorage.getItem('pos.pending-deposit.v1')).toContain(ids()[0]);

    open('DV-2');
    expect(screen.getByTestId('deposit-resumed')).toBeTruthy();
    fireEvent.click(screen.getByTestId('deposit-retry'));
    await waitFor(() => expect(depositRecord).toHaveBeenCalledTimes(2));
    expect(depositRecord.mock.calls[1]![0]).toEqual(depositRecord.mock.calls[0]![0]);
  });

  it('refus métier en espèces : saisie libérée, nouvelle clé', async () => {
    depositRecord.mockRejectedValue(new ApiError('SESSION_NOT_OPEN', undefined, null, 409));
    open();
    submitCash();
    await screen.findByTestId('deposit-error');
    expect(usePendingDepositStore.getState().pending).toBeNull();
    fireEvent.click(screen.getByTestId('deposit-submit'));
    await waitFor(() => expect(depositRecord).toHaveBeenCalledTimes(2));
    expect(ids()[0]).not.toBe(ids()[1]);
  });

  it('réponse perdue puis client introuvable au rejeu : opération conservée', async () => {
    depositRecord.mockRejectedValueOnce(new ApiError('NETWORK'));
    depositRecord.mockRejectedValueOnce(new ApiError('NOT_FOUND', 'x', null, 404));
    open();
    submitCash();
    fireEvent.click(await screen.findByTestId('deposit-retry'));
    await waitFor(() => expect(depositRecord).toHaveBeenCalledTimes(2));
    await screen.findByTestId('deposit-error');
    expect(usePendingDepositStore.getState().pending?.client_deposit_id).toBe(ids()[0]);
  });

  it('refus d’une CB débitée : opération conservée', async () => {
    usePendingDepositStore.getState().save({
      client_deposit_id: 'k1',
      target: target('DV-1'),
      method: 'cb',
      amount_cents: 2_000,
      reference: null,
      reason: null,
      tpe_response: { status: 'approved' },
      created_at: '2026-12-23T08:00:00.000Z',
    });
    depositRecord.mockRejectedValue(new ApiError('QUOTE_NOT_FOUND' as never, 'x', null, 404));
    open();
    fireEvent.click(screen.getByTestId('deposit-retry'));
    await screen.findByTestId('deposit-error');
    expect(usePendingDepositStore.getState().pending?.client_deposit_id).toBe('k1');
  });

  it('réseau, 5xx et refus d’accès ne prouvent pas l’absence d’enregistrement', () => {
    expect(isDefiniteDepositRefusal(new ApiError('TIMEOUT'))).toBe(false);
    expect(isDefiniteDepositRefusal(new ApiError('INTERNAL', 'x', null, 500))).toBe(false);
    expect(isDefiniteDepositRefusal(new ApiError('UNAUTHORIZED', 'x', null, 401))).toBe(false);
    expect(isDefiniteDepositRefusal(new Error('x'))).toBe(false);
    expect(isDefiniteDepositRefusal(new ApiError('VALIDATION', 'x', null, 400))).toBe(true);
  });
});
