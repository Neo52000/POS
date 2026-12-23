import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  ids: [] as string[],
  inSizes: [] as number[],
  failPayments: false,
}));

/** PostgREST simulé : 1000 lignes au plus par réponse. */
vi.mock('@/lib/supabase', () => {
  const transactions = () => {
    let after = '';
    const q = {
      select: () => q,
      eq: () => q,
      order: () => q,
      gt: (_col: string, v: string) => {
        after = v;
        return q;
      },
      limit: async (n: number) => ({
        data: h.ids
          .filter((id) => id > after)
          .slice(0, Math.min(n, 1000))
          .map((id) => ({ id })),
        error: null,
      }),
    };
    return q;
  };
  const payments = () => ({
    select: () => ({
      in: async (_col: string, ids: string[]) => {
        h.inSizes.push(ids.length);
        if (h.failPayments) return { data: null, error: { message: 'boom' } };
        return {
          data: ids.map((id) => ({ transaction_id: id, method: 'cash', amount_cents: '150' })),
          error: null,
        };
      },
    }),
  });
  return {
    supabase: { from: (t: string) => (t === 'pos_payments' ? payments() : transactions()) },
  };
});

import { fetchSessionTicketIds, fetchTicketPayments } from './ticketPayments';

const uuid = (n: number) => `a0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

describe('règlements par lots', () => {
  beforeEach(() => {
    h.ids = Array.from({ length: 2345 }, (_, i) => uuid(i));
    h.inSizes = [];
    h.failPayments = false;
  });

  it('lit tous les tickets d’une session au-delà de 1000', async () => {
    expect(await fetchSessionTicketIds('s1')).toEqual(h.ids);
  });

  it('découpe les règlements par lots de 100 et convertit les montants', async () => {
    const out = await fetchTicketPayments(h.ids.slice(0, 250));
    expect(h.inSizes).toEqual([100, 100, 50]);
    expect(out).toHaveLength(250);
    expect(out[0]).toEqual({ transaction_id: uuid(0), method: 'cash', amount_cents: 150 });
  });

  it('aucun ticket : aucun appel ; lot en erreur : lève', async () => {
    expect(await fetchTicketPayments([])).toEqual([]);
    expect(h.inSizes).toEqual([]);
    h.failPayments = true;
    await expect(fetchTicketPayments([uuid(1)])).rejects.toThrow('boom');
  });
});
