import { vi } from 'vitest';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Json = Record<string, any>;

export const SYSTEM_ID = '01890000-0000-7000-8000-00000000aaaa';
export const LOCATION_ID = '01890000-0000-7000-8000-00000000bbbb';
export const ENV: Record<string, string> = {
  FISKALY_MODE: 'live',
  FISKALY_API_KEY: 'cle',
  FISKALY_API_SECRET: 'secret',
  FISKALY_BASE_URL: 'https://live.api.fiskaly.com',
  FISKALY_LOCATION_ID: LOCATION_ID,
};
export const VAT_RATES = [
  { code: 'STANDARD', percentage: '20.00', description: 'normal' },
  { code: 'REDUCED_1', percentage: '10.00', description: 'intermédiaire' },
  { code: 'REDUCED_2', percentage: '5.50', description: 'réduit' },
];

export const token = () =>
  Response.json({
    content: {
      authentication: {
        type: 'JWT',
        bearer: 'jeton',
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      },
    },
  });

/** Identifiant UUID v7 daté. */
function uuid7(at: number, n: number): string {
  const t = at.toString(16).padStart(12, '0');
  return `${t.slice(0, 8)}-${t.slice(8)}-7000-8000-${n.toString(16).padStart(12, '0')}`;
}

/**
 * Fiskaly simulé d'après le contrat 2026-06-01 : idempotence, listes paginées du plus récent au
 * plus ancien. `lose` : numéros des écritures appliquées dont la réponse est perdue.
 */
export function fakeFiskaly(lose: number[] = [], pageSize = 100) {
  const records: Json[] = [];
  const systems: Json[] = [];
  const cache = new Map<string, { body: string; res: Json }>();
  const calls: Array<{ method: string; path: string; headers: Json; body: Json }> = [];
  let writes = 0;
  let clock = Date.now();

  const create = (path: string, body: Json): Json => {
    const id = uuid7(clock++, records.length + systems.length + 1);
    if (path === '/systems') {
      const system = {
        content: { id, state: 'ACQUIRED', vat_rates: VAT_RATES, ...body.content },
        metadata: body.metadata,
      };
      systems.push(system);
      return system;
    }
    const { type, operation } = body.content;
    const record: Json = {
      content: { id, type: `${type}::${operation.type}`, state: 'COMPLETED', mode: 'FINISHED' },
      metadata: body.metadata,
    };
    if (type === 'TRANSACTION') {
      record.content.journal = { signature: `sig-${id}`, signed_at: new Date(clock).toISOString() };
    }
    records.push(record);
    return record;
  };

  const handle = (method: string, url: URL, headers: Json, raw: string): Response => {
    const path = url.pathname;
    if (method === 'GET') {
      if (path === '/systems' || path === '/records') {
        const types = url.searchParams.get('type')?.split(',');
        const all = (path === '/systems' ? systems : records)
          .filter((r) => !types || types.includes(r.content.type))
          .sort((a, b) => (a.content.id < b.content.id ? 1 : -1));
        const from = Number(url.searchParams.get('token') ?? 0);
        const more = from + pageSize < all.length;
        return Response.json({
          results: all.slice(from, from + pageSize),
          ...(more ? { pagination: { token: String(from + pageSize), limit: pageSize } } : {}),
        });
      }
      const id = path.split('/')[2];
      if (id === SYSTEM_ID)
        return Response.json({ content: { id, state: 'COMMISSIONED', vat_rates: VAT_RATES } });
      const hit = [...systems, ...records].find((r) => r.content.id === id);
      return hit ? Response.json(hit) : Response.json({}, { status: 404 });
    }
    const key = `${method} ${path} ${headers['X-Idempotency-Key']}`;
    const known = cache.get(key);
    if (known) {
      return known.body === raw ? Response.json(known.res) : Response.json({}, { status: 422 });
    }
    const body = JSON.parse(raw) as Json;
    let res: Json;
    if (method === 'PATCH') {
      res = systems.find((s) => s.content.id === path.split('/')[2])!;
      res.content.state = body.content.state;
    } else {
      res = create(path, body);
    }
    cache.set(key, { body: raw, res: structuredClone(res) });
    return Response.json(res);
  };

  vi.stubGlobal('fetch', (href: string, init: { method: string; headers: Json; body?: string }) => {
    const url = new URL(href);
    calls.push({
      method: init.method,
      path: url.pathname,
      headers: init.headers,
      body: init.body ? JSON.parse(init.body) : {},
    });
    if (url.pathname === '/tokens') return Promise.resolve(token());
    const res = handle(init.method, url, init.headers, init.body ?? '');
    if (init.method !== 'GET') writes += 1;
    return init.method !== 'GET' && lose.includes(writes)
      ? Promise.reject(new TypeError('réponse perdue'))
      : Promise.resolve(res);
  });

  return {
    records,
    systems,
    calls,
    receipts: () => records.filter((r) => r.content.type.startsWith('TRANSACTION')),
    intentions: () => records.filter((r) => r.content.type.startsWith('INTENTION')),
    /** Les réponses gardées 24 h par Fiskaly sont oubliées. */
    forgetIdempotency: () => cache.clear(),
    /** Enregistrements d'autres tickets, placés autour du nôtre. */
    addNoise: (n: number, at: number) => {
      for (let i = 0; i < n; i++) {
        records.push({
          content: {
            id: uuid7(at + i, 0xf0000 + i),
            type: 'TRANSACTION::RECEIPT',
            state: 'COMPLETED',
          },
          metadata: { pos_transaction_id: `autre-${i}` },
        });
      }
    },
  };
}
