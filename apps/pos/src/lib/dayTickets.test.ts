import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ total: 0, cap: 1000, fail: false, calls: [] as unknown[] }));

/** PostgREST simulé : `cap` lignes au plus par réponse, RPC comprises. */
vi.mock('@/lib/supabase', () => ({
  supabase: {
    rpc: (name: string, params: unknown) => {
      h.calls.push([name, params]);
      let after = 0;
      const q = {
        gt: (_col: string, v: number) => {
          after = v;
          return q;
        },
        order: () => q,
        limit: async (n: number) =>
          h.fail
            ? { data: null, error: { message: 'boom' } }
            : {
                data: Array.from({ length: h.total }, (_, i) => ({ ticket_number: i + 1 }))
                  .filter((t) => t.ticket_number > after)
                  .slice(0, Math.min(n, h.cap)),
                error: null,
              },
      };
      return q;
    },
  },
}));

import { fetchDayTickets } from './dayTickets';

describe('fetchDayTickets', () => {
  beforeEach(() => {
    h.total = 0;
    h.cap = 1000;
    h.fail = false;
    h.calls = [];
  });

  it.each([1000, 100])('lit toute la journée malgré un plafond de %i lignes', async (cap) => {
    h.total = 2345;
    h.cap = cap;
    const numbers = (await fetchDayTickets('r1', '2026-12-23')).map((t) => t.ticket_number);
    expect(numbers).toEqual(Array.from({ length: 2345 }, (_, i) => 2345 - i));
    expect(h.calls[0]).toEqual([
      'pos_today_transactions',
      { p_register_id: 'r1', p_date: '2026-12-23' },
    ]);
  });

  it('jour sans ticket : une lecture ; erreur : lève', async () => {
    expect(await fetchDayTickets('r1', '2026-12-23')).toEqual([]);
    expect(h.calls).toHaveLength(1);
    h.fail = true;
    await expect(fetchDayTickets('r1', '2026-12-23')).rejects.toThrow('boom');
  });
});
