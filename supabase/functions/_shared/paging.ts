// PostgREST plafonne chaque réponse (1000 lignes par défaut sur Supabase), y compris pour une RPC
// `RETURNS TABLE`, sans le signaler. Lecture page par page jusqu'à une page vide : le résultat est
// complet quel que soit le plafond du serveur. La requête doit avoir un ordre total (clé unique).
import { ApiError } from './http.ts';

const PAGE = 1000;

interface PageResult<T> {
  data: T[] | null;
  error: { message: string } | null;
}

export async function fetchAll<T>(
  label: string,
  page: (from: number, to: number) => PromiseLike<PageResult<T>>,
): Promise<T[]> {
  const out: T[] = [];
  for (;;) {
    const { data, error } = await page(out.length, out.length + PAGE - 1);
    if (error) throw new ApiError('DB_ERROR', `${label}: ${error.message}`);
    if (!data || data.length === 0) return out;
    for (const row of data) out.push(row);
  }
}
