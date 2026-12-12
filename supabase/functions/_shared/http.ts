import { corsHeaders } from './cors.ts';

export type ErrorCode =
  | 'UNAUTHORIZED'
  | 'FORBIDDEN_ROLE'
  | 'VALIDATION'
  | 'SESSION_NOT_OPEN'
  | 'SESSION_STALE'
  | 'SESSION_ALREADY_OPEN'
  | 'TOTALS_MISMATCH'
  | 'PAYMENTS_MISMATCH'
  | 'REFUND_EXCEEDS_SOLD'
  | 'REFUND_TARGET_NOT_FOUND'
  | 'QUOTE_NOT_FOUND'
  | 'DEPOSIT_NOT_FOUND'
  | 'DEPOSIT_CUSTOMER_MISMATCH'
  | 'DEPOSIT_INSUFFICIENT'
  | 'NOT_FOUND'
  | 'REGISTER_NOT_FOUND'
  | 'BUSINESS_AT_OUT_OF_RANGE'
  | 'CHAIN_INCONSISTENT'
  | 'PERIOD_NOT_ENDED'
  | 'SESSION_OPEN_IN_PERIOD'
  | 'NOTHING_TO_CLOSE'
  | 'DB_ERROR'
  | 'FISKALY_ERROR'
  | 'DELIVERY_FAILED'
  | 'INTERNAL';

const STATUS_BY_CODE: Record<ErrorCode, number> = {
  UNAUTHORIZED: 401,
  FORBIDDEN_ROLE: 403,
  VALIDATION: 400,
  SESSION_NOT_OPEN: 409,
  // Session ouverte avant le jour courant (Europe/Paris) : Z1 de la veille obligatoire (0.4.0).
  SESSION_STALE: 409,
  SESSION_ALREADY_OPEN: 409,
  TOTALS_MISMATCH: 422,
  PAYMENTS_MISMATCH: 422,
  REFUND_EXCEEDS_SOLD: 422,
  REFUND_TARGET_NOT_FOUND: 404,
  QUOTE_NOT_FOUND: 404,
  // Acomptes (0.6.0) : code ACP inconnu, acompte d'un autre client, solde insuffisant.
  DEPOSIT_NOT_FOUND: 404,
  DEPOSIT_CUSTOMER_MISMATCH: 422,
  DEPOSIT_INSUFFICIENT: 422,
  NOT_FOUND: 404,
  REGISTER_NOT_FOUND: 404,
  // Horodatage métier hors des bornes pos_settings.clock_tolerance (lot 4).
  BUSINESS_AT_OUT_OF_RANGE: 422,
  // Chaîne de hash incohérente (verrou/tête de chaîne) : ne jamais rejouer aveuglément.
  CHAIN_INCONSISTENT: 409,
  // Archive / clôture demandée pour une période non terminée (period_end > maintenant).
  PERIOD_NOT_ENDED: 409,
  // Z2 / Z3 : une session ouverte avant la fin de période n'a pas encore son Z1.
  SESSION_OPEN_IN_PERIOD: 409,
  // Z2 / Z3 : aucune clôture journalière avant la fin de période (avant mise en service).
  NOTHING_TO_CLOSE: 409,
  DB_ERROR: 500,
  FISKALY_ERROR: 502,
  // Envoi du ticket dématérialisé (Brevo) refusé ou injoignable.
  DELIVERY_FAILED: 502,
  INTERNAL: 500,
};

export class ApiError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message?: string,
    public readonly details?: unknown,
  ) {
    super(message ?? code);
  }
}

export function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

export function errorResponse(err: unknown): Response {
  if (err instanceof ApiError) {
    return json(STATUS_BY_CODE[err.code], {
      error: { code: err.code, message: err.message, details: err.details ?? null },
    });
  }
  // Erreurs plpgsql : MESSAGE = code métier (voir SPEC §5), DETAIL = json.
  const pg = err as { message?: string; details?: string; code?: string };
  if (pg && typeof pg.message === 'string' && pg.message in STATUS_BY_CODE) {
    const code = pg.message as ErrorCode;
    let details: unknown = pg.details ?? null;
    if (typeof details === 'string') {
      try {
        details = JSON.parse(details);
      } catch {
        // détail non JSON : conservé tel quel
      }
    }
    return json(STATUS_BY_CODE[code], { error: { code, message: code, details } });
  }
  console.error('[edge] unhandled error', err);
  return json(500, {
    error: { code: 'INTERNAL', message: err instanceof Error ? err.message : 'Erreur interne' },
  });
}

export function handleOptions(req: Request): Response | null {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  return null;
}

export async function readJson<T = unknown>(req: Request): Promise<T> {
  try {
    return (await req.json()) as T;
  } catch {
    throw new ApiError('VALIDATION', 'Corps JSON invalide');
  }
}
