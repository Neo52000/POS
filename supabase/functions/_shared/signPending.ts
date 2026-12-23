// Rejeu des signatures en attente, caisse par caisse. Module pur (signataire injecté) : testé par
// Vitest dans `scripts/signPending.test.ts`.

export interface PendingTicket {
  id: string;
  register_id: string;
}

export interface SignPendingResult {
  signed: number;
  failed: number;
}

/**
 * Signe les tickets dans l'ordre reçu. Une signature encore en attente arrête SA caisse (l'ordre des
 * tickets est gardé, reprise au prochain passage), jamais les autres. Une exception arrête aussi sa
 * caisse ; la première est relancée à la fin, pour que le cron voie l'échec.
 */
export async function signPending(
  tickets: readonly PendingTicket[],
  sign: (id: string) => Promise<{ status: 'signed' | 'pending_signature' | 'failed' }>,
): Promise<SignPendingResult> {
  const blocked = new Set<string>();
  const errors: unknown[] = [];
  let signed = 0;
  let failed = 0;
  for (const t of tickets) {
    if (blocked.has(t.register_id)) continue;
    try {
      const { status } = await sign(t.id);
      if (status === 'signed') signed++;
      else if (status === 'failed') failed++;
      else blocked.add(t.register_id);
    } catch (e) {
      console.error(`[signPending] ${t.id}: ${e instanceof Error ? e.message : String(e)}`);
      blocked.add(t.register_id);
      errors.push(e);
    }
  }
  if (errors.length > 0) throw errors[0];
  return { signed, failed };
}
