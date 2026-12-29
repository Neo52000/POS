import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { signTransaction } from '../../supabase/functions/_shared/signing.ts';

type Db = Parameters<typeof signTransaction>[0];
type Resource = Record<string, unknown>;

const ENV: Record<string, string> = {
  FISKALY_MODE: 'live',
  FISKALY_API_KEY: 'cle',
  FISKALY_API_SECRET: 'secret',
  FISKALY_BASE_URL: 'https://live.api.fiskaly.com',
};

/** Base simulée qui garde l'état du ticket et le System de la caisse d'un essai à l'autre. */
function fakeDb(systemId: string | null = 'sys') {
  const ticket = { attempts: 0, status: 'pending_signature', recordId: null as unknown };
  const register = { id: 'caisse', code: 'C1', fiskaly_env: 'live', fiskaly_system_id: systemId };
  const rpc = (name: string, args: Record<string, unknown>) => {
    if (name === 'pos_transaction_full') {
      const transaction = {
        id: 'ticket',
        register_id: register.id,
        ticket_number: 1,
        business_at: '2026-12-23T10:00:00.000Z',
        hash: 'empreinte',
        signature_status: ticket.status,
        signature_attempts: ticket.attempts,
      };
      return Promise.resolve({ data: { transaction, register: { ...register } }, error: null });
    }
    if (name === 'pos_mark_signature') {
      ticket.attempts += 1;
      ticket.status = String(args.p_status);
      ticket.recordId = args.p_record_id;
    }
    if (name === 'pos_admin_update_register') {
      Object.assign(register, args.p_patch);
    }
    return Promise.resolve({ data: null, error: null });
  };
  return { db: { rpc } as unknown as Db, ticket, register };
}

/**
 * Fiskaly simulé avec mémoire. Refuse (409) de recréer une ressource existante et de toucher un
 * enregistrement terminé. `lose` : numéros des écritures appliquées dont la réponse est perdue.
 */
function fiskaly(lose: number[] = []) {
  const store = new Map<string, Resource>();
  let writes = 0;
  let signatures = 0;
  const apply = (method: string, url: string, body: Resource): Response => {
    const current = store.get(url);
    if (method === 'GET') {
      return current ? Response.json(current) : Response.json({}, { status: 404 });
    }
    writes += 1;
    const isRecord = url.includes('/records/');
    if (isRecord && body.state === 'FINISHED') {
      if (current?.state !== 'ACTIVE') return Response.json({}, { status: 409 });
      signatures += 1;
      store.set(url, { ...current, ...body, signature: { value: `sig${signatures}` } });
    } else if (method === 'PATCH') {
      if (current?.state !== 'CREATED') return Response.json({}, { status: 409 });
      store.set(url, { ...current, ...body });
    } else {
      if (current) return Response.json({}, { status: 409 });
      store.set(url, { state: 'CREATED', ...body });
    }
    return Response.json(store.get(url));
  };
  vi.stubGlobal('fetch', (url: string, init: { method: string; body?: string }) => {
    if (url.endsWith('/auth')) return Promise.resolve(Response.json({ access_token: 'jeton' }));
    const res = apply(init.method, url, init.body ? (JSON.parse(init.body) as Resource) : {});
    return init.method !== 'GET' && lose.includes(writes)
      ? Promise.reject(new TypeError('réponse perdue'))
      : Promise.resolve(res);
  });
  return {
    store,
    signatures: () => signatures,
    urls: (part: string) => [...store.keys()].filter((u) => u.includes(part)),
  };
}

beforeEach(() => {
  vi.stubGlobal('Deno', { env: { get: (k: string) => ENV[k] } });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const sign = async (db: Db) => (await signTransaction(db, 'ticket')).status;

describe('réponse Fiskaly perdue : un seul enregistrement par ticket', () => {
  it.each([
    ['à l’ouverture', 1],
    ['à la signature', 2],
  ])('%s', async (_, lost) => {
    const server = fiskaly([lost]);
    const { db, ticket } = fakeDb();
    expect(await sign(db)).toBe('pending_signature');
    expect(await sign(db)).toBe('signed');
    expect(server.urls('/records/')).toHaveLength(1);
    expect(server.signatures()).toBe(1);
    expect(ticket.recordId).toBe('ticket');
  });

  it('essai interrompu avant toute trace en base : signature reprise', async () => {
    const server = fiskaly([2]);
    const { db, ticket } = fakeDb();
    await sign(db);
    ticket.attempts = 0;
    expect(await sign(db)).toBe('signed');
    expect(server.signatures()).toBe(1);
  });

  it('enregistrement resté ouvert, sans trace en base : terminé', async () => {
    const server = fiskaly([1]);
    const { db, ticket } = fakeDb();
    await sign(db);
    ticket.attempts = 0;
    expect(await sign(db)).toBe('signed');
    expect(server.signatures()).toBe(1);
  });

  it('empreinte différente chez Fiskaly : refusée', async () => {
    const server = fiskaly([2]);
    const { db } = fakeDb();
    await sign(db);
    const [url] = server.urls('/records/');
    server.store.set(url!, { ...server.store.get(url!), metadata: { pos_hash: 'autre' } });
    const out = await signTransaction(db, 'ticket');
    expect(out.status).toBe('pending_signature');
    expect(out.error).toContain('autre empreinte');
  });
});

describe('mise en service de la caisse, réponse perdue', () => {
  it.each([
    ['à la création', 1],
    ['à l’activation', 2],
  ])('%s : un seul System', async (_, lost) => {
    const server = fiskaly([lost]);
    const { db, register } = fakeDb(null);
    expect(await sign(db)).toBe('pending_signature');
    expect(await sign(db)).toBe('signed');
    expect(register.fiskaly_system_id).toBe('caisse');
    expect(server.urls('/systems/').filter((u) => !u.includes('/records/'))).toHaveLength(1);
  });
});
