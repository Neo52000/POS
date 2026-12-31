// Cron nocturne : relève les clôtures signées par Fiskaly sur les trois derniers jours.
// Le rapprochement avec pos_closings (RPC pos_mark_closing_synced) reste à écrire : il faut d'abord
// lire sur l'environnement TEST où Fiskaly indique la période d'une clôture.
import { requireService } from '../_shared/auth.ts';
import { getFiskalyClient, isFiskalyNotConfigured, isFiskalyId } from '../_shared/fiskaly/index.ts';
import { errorResponse, handleOptions, json } from '../_shared/http.ts';

Deno.serve(async (req) => {
  const pre = handleOptions(req);
  if (pre) return pre;
  try {
    const { db } = requireService(req);
    const to = new Date();
    const from = new Date(to.getTime() - 3 * 86_400_000);
    const { data: registers, error } = await db
      .from('pos_registers')
      .select('id, code, fiskaly_system_id, fiskaly_env')
      .eq('is_active', true);
    if (error) throw error;

    const unmatched: string[] = [];
    const notConfigured: string[] = [];
    const modes: Record<string, string> = {};
    type Reg = { id: string; code: string; fiskaly_system_id: string | null; fiskaly_env: string | null };
    for (const r of (registers ?? []) as Reg[]) {
      if (!r.fiskaly_system_id) continue;
      let fiskaly;
      try {
        // Caisse live : jamais de mock (FISKALY_NOT_CONFIGURED → caisse ignorée, signalée).
        fiskaly = getFiskalyClient(r);
      } catch (e) {
        if (!isFiskalyNotConfigured(e)) throw e;
        notConfigured.push(r.code);
        continue;
      }
      modes[r.code] = fiskaly.mode;
      // Identifiant de simulation resté sur une caisse passée au client réel : rien à relever.
      if (fiskaly.mode === 'live' && !isFiskalyId(r.fiskaly_system_id)) continue;
      const closings = await fiskaly.listClosings(r.fiskaly_system_id, from.toISOString(), to.toISOString());
      // La spécification ne donne pas la période d'une clôture : aucun rapprochement automatique
      // avec pos_closings, plutôt qu'un rapprochement deviné. Chaque clôture est signalée.
      for (const c of closings) unmatched.push(`${r.code}:${c.period_type}:${c.signed_at ?? '?'}:${c.closing_id}`);
    }
    return json(200, { modes, matched: 0, unmatched, not_configured: notConfigured });
  } catch (e) {
    return errorResponse(e);
  }
});
