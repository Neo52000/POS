import { describe, expect, it } from 'vitest';
import { loadTransactionFull } from '../supabase/functions/_shared/signing.ts';

const db = (data: unknown, message?: string) =>
  ({
    rpc: () => Promise.resolve({ data, error: message ? { message } : null }),
  }) as unknown as Parameters<typeof loadTransactionFull>[0];

describe('loadTransactionFull', () => {
  it('rend le ticket', async () => {
    expect(await loadTransactionFull(db({ transaction: { id: 't' } }), 't')).toEqual({
      transaction: { id: 't' },
    });
  });

  it.each([
    ['erreur métier de la RPC', db(null, 'TRANSACTION_NOT_FOUND')],
    ['réponse vide', db(null)],
  ])('ticket absent (%s) : NOT_FOUND', async (_, client) => {
    await expect(loadTransactionFull(client, 't')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('panne : jamais présentée comme un ticket absent', async () => {
    const error = await loadTransactionFull(db(null, 'connection reset'), 't').catch((e) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe('pos_transaction_full: connection reset');
    expect(error.code).toBeUndefined();
  });
});
