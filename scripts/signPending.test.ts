import { afterEach, describe, expect, it, vi } from 'vitest';
import { signPending, type PendingTicket } from '../supabase/functions/_shared/signPending.ts';

type Status = 'signed' | 'pending_signature' | 'failed';

const t = (id: string): PendingTicket => ({ id, register_id: id.slice(0, 1) });

/** Signataire simulé : statut par ticket (`signed` par défaut), trace des appels. */
function signer(outcomes: Record<string, Status | Error> = {}) {
  const calls: string[] = [];
  const sign = (id: string): Promise<{ status: Status }> => {
    calls.push(id);
    const out = outcomes[id] ?? 'signed';
    return out instanceof Error ? Promise.reject(out) : Promise.resolve({ status: out });
  };
  return { calls, sign };
}

afterEach(() => vi.restoreAllMocks());

describe('signPending', () => {
  it('une caisse en attente ne retarde pas les autres et garde son ordre', async () => {
    const { calls, sign } = signer({ a1: 'pending_signature' });
    const out = await signPending([t('a1'), t('b1'), t('a2'), t('b2')], sign);
    expect(calls).toEqual(['a1', 'b1', 'b2']);
    expect(out).toEqual({ signed: 2, failed: 0 });
  });

  it('un ticket en échec définitif laisse passer le suivant de la même caisse', async () => {
    const { calls, sign } = signer({ a1: 'failed' });
    expect(await signPending([t('a1'), t('a2')], sign)).toEqual({ signed: 1, failed: 1 });
    expect(calls).toEqual(['a1', 'a2']);
  });

  it('une exception arrête sa caisse, les autres sont signées, puis elle est relancée', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { calls, sign } = signer({ a1: new Error('base injoignable') });
    await expect(signPending([t('a1'), t('b1'), t('a2')], sign)).rejects.toThrow(
      'base injoignable',
    );
    expect(calls).toEqual(['a1', 'b1']);
  });

  it('rien en attente', async () => {
    expect(await signPending([], signer().sign)).toEqual({ signed: 0, failed: 0 });
  });
});
