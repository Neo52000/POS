import { describe, expect, it } from 'vitest';
import { fetchAll } from '../supabase/functions/_shared/paging.ts';

/** PostgREST simulé : au plus `cap` lignes par réponse, quel que soit l'intervalle demandé. */
const server = (total: number, cap: number) => (from: number, to: number) =>
  Promise.resolve({
    data: Array.from({ length: total }, (_, i) => i).slice(from, Math.min(to + 1, from + cap)),
    error: null,
  });

describe('fetchAll (Edge Functions)', () => {
  it.each([
    [0, 1000],
    [1000, 1000],
    [2500, 1000],
    [730, 100],
  ])('lit %i lignes avec un plafond serveur de %i', async (total, cap) => {
    const rows = await fetchAll('t', server(total, cap));
    expect(rows).toEqual(Array.from({ length: total }, (_, i) => i));
  });

  it('une page en erreur lève : jamais de résultat partiel', async () => {
    const page = (from: number) =>
      Promise.resolve(
        from === 0 ? { data: [1, 2], error: null } : { data: null, error: { message: 'boom' } },
      );
    await expect(fetchAll('lignes', page)).rejects.toThrow('lignes: boom');
  });
});
