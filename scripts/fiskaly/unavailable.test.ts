import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { signTransaction } from '../../supabase/functions/_shared/signing.ts';

type Db = Parameters<typeof signTransaction>[0];
interface Rpc {
  name: string;
  args: Record<string, unknown>;
}

const ENV: Record<string, string> = {
  FISKALY_MODE: 'live',
  FISKALY_API_KEY: 'cle',
  FISKALY_API_SECRET: 'secret',
  FISKALY_BASE_URL: 'https://live.api.fiskaly.com',
};

/** Base simulée : un ticket avec `attempts` tentatives, trace des RPC d'écriture. */
function fakeDb(attempts: number, markError?: string) {
  const writes: Rpc[] = [];
  const rpc = (name: string, args: Record<string, unknown>) => {
    if (name === 'pos_transaction_full') {
      const transaction = {
        id: 't',
        register_id: 'r',
        ticket_number: 1,
        business_at: '2026-12-23T10:00:00.000Z',
        signature_status: 'pending_signature',
        signature_attempts: attempts,
      };
      const register = { id: 'r', code: 'C1', fiskaly_env: 'live', fiskaly_system_id: 'sys' };
      return Promise.resolve({ data: { transaction, register }, error: null });
    }
    writes.push({ name, args });
    const failed = name === 'pos_mark_signature' && args.p_status === 'signed' && markError;
    return Promise.resolve({ data: null, error: failed ? { message: markError } : null });
  };
  return { db: { rpc } as unknown as Db, writes };
}

/** Fiskaly simulé : authentification acceptée, `record` répond aux appels de signature. */
function fiskaly(record: () => Promise<Response>) {
  vi.stubGlobal('fetch', (url: string) =>
    url.endsWith('/auth') ? Promise.resolve(Response.json({ access_token: 'jeton' })) : record(),
  );
}

const http = (status: number) => () => Promise.resolve(Response.json({}, { status }));
const network = () => Promise.reject(new TypeError('connexion coupée'));
const marks = (writes: Rpc[]) =>
  writes.filter((w) => w.name === 'pos_mark_signature').map((w) => w.args.p_status);

beforeEach(() => {
  vi.stubGlobal('Deno', { env: { get: (k: string) => ENV[k] } });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('signTransaction, Fiskaly injoignable', () => {
  it.each([
    ['réseau coupé', network],
    ...[401, 408, 429, 502, 503, 504].map((s) => [`HTTP ${s}`, http(s)] as const),
  ])('%s : en attente à la 50ᵉ tentative, rien d’écrit', async (_, record) => {
    fiskaly(record);
    const { db, writes } = fakeDb(49);
    expect((await signTransaction(db, 't')).status).toBe('pending_signature');
    expect(writes).toEqual([]);
  });

  it('première tentative : une seule trace', async () => {
    fiskaly(network);
    const { db, writes } = fakeDb(0);
    expect((await signTransaction(db, 't')).status).toBe('pending_signature');
    expect(writes.map((w) => w.name)).toEqual(['pos_mark_signature']);
    expect(marks(writes)).toEqual(['pending_signature']);
  });
});

describe('signTransaction, erreurs comptées', () => {
  it.each([
    ['ticket refusé (422)', http(422)],
    ['HTTP 403', http(403)],
    ['HTTP 500', http(500)],
    ['réponse sans signature', http(200)],
  ])('%s : comptée, failed à la 50ᵉ', async (_, record) => {
    fiskaly(record);
    const before = fakeDb(48);
    expect((await signTransaction(before.db, 't')).status).toBe('pending_signature');
    expect(marks(before.writes)).toEqual(['pending_signature']);
    const last = fakeDb(49);
    expect((await signTransaction(last.db, 't')).status).toBe('failed');
    expect(marks(last.writes)).toEqual(['failed']);
  });

  it('panne de la base après signature : comptée', async () => {
    fiskaly(() => Promise.resolve(Response.json({ signature: 'sig' })));
    const { db, writes } = fakeDb(3, 'connection reset');
    expect((await signTransaction(db, 't')).status).toBe('pending_signature');
    expect(marks(writes)).toEqual(['signed', 'pending_signature']);
  });
});

it('Fiskaly rétabli : le ticket est signé', async () => {
  fiskaly(() => Promise.resolve(Response.json({ signature: 'sig' })));
  const { db, writes } = fakeDb(1);
  expect((await signTransaction(db, 't')).status).toBe('signed');
  expect(marks(writes)).toEqual(['signed']);
});
