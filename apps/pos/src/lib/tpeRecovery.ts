import { BRIDGE_MAX_PAYMENT_MS, bridge } from '@/lib/bridge';
import type { BridgePaymentResult } from '@/lib/bridge';

export const RECOVERY_INTERVAL_MS = 2_000;
/** Interrogations sans réponse utile (pont muet, transaction inconnue) avant d'abandonner. */
export const RECOVERY_MAX_MISSES = 3;

/** Échecs de connexion au TPE : le montant n'a jamais été envoyé, donc aucun débit possible. */
const NOT_SENT_CODES = new Set([
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'EHOSTDOWN',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ETIMEDOUT',
]);

/** Résultat du pont qui n'exclut pas un débit (docs/TPE-CAISSE-AP.md §4). */
export function isUncertainResult(result: BridgePaymentResult): boolean {
  if (result.status === 'timeout') return true;
  return result.status === 'error' && !NOT_SENT_CODES.has(result.code ?? '');
}

/**
 * Réponse de `POST /payment` perdue : retrouve le résultat de la même transaction, sans jamais
 * relancer de débit. `null` si l'issue reste inconnue.
 */
export async function recoverPayment(
  txnId: string,
  wsResult: Promise<BridgePaymentResult>,
): Promise<BridgePaymentResult | null> {
  const deadline = Date.now() + BRIDGE_MAX_PAYMENT_MS;
  let misses = 0;
  while (Date.now() < deadline) {
    const found = await bridge.paymentStatus(txnId).catch(() => null);
    if (found?.state === 'done') return found.result;
    misses = found ? 0 : misses + 1;
    if (misses >= RECOVERY_MAX_MISSES) return null;
    const late = await Promise.race([
      wsResult,
      new Promise<null>((r) => setTimeout(() => r(null), RECOVERY_INTERVAL_MS)),
    ]);
    if (late) return late;
  }
  return null;
}
