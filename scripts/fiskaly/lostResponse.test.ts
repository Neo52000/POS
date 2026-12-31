import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { signTransaction } from '../../supabase/functions/_shared/signing.ts';
import { ENV, fakeFiskaly, SYSTEM_ID } from './fakeServer';

type Db = Parameters<typeof signTransaction>[0];
const HOUR = 3_600_000;
let registers = 0;

/** Base simulée qui garde l'état du ticket et le System de la caisse d'un essai à l'autre. */
function fakeDb(opts: { systemId?: string | null; ageMs?: number } = {}) {
  const { systemId = SYSTEM_ID, ageMs = 0 } = opts;
  const businessAt = new Date(Date.now() - ageMs).toISOString();
  const ticket = { attempts: 0, status: 'pending_signature', recordId: null as unknown };
  const register = {
    id: `caisse-${++registers}`,
    code: 'C1',
    fiskaly_env: 'live',
    fiskaly_system_id: systemId,
  };
  const rpc = (name: string, args: Record<string, unknown>) => {
    if (name === 'pos_transaction_full') {
      const transaction = {
        id: 'ticket',
        register_id: register.id,
        ticket_number: 1,
        business_at: businessAt,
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
  describe.each([
    ['ticket récent (idempotence)', 0],
    ['ticket de deux jours (recherche)', 48 * HOUR],
  ])('%s', (_, ageMs) => {
    it.each([
      ['à l’intention', 1],
      ['à la signature', 2],
    ])('%s', async (_, lost) => {
      const server = fakeFiskaly([lost]);
      const { db, ticket } = fakeDb({ ageMs });
      expect(await sign(db)).toBe('pending_signature');
      // Essai interrompu avant toute trace en base : la reprise ne doit pas s'y fier.
      ticket.attempts = 0;
      if (ageMs > 0) server.forgetIdempotency();
      expect(await sign(db)).toBe('signed');
      expect(server.intentions()).toHaveLength(1);
      expect(server.receipts()).toHaveLength(1);
      expect(ticket.recordId).toBe(server.receipts()[0]!.content.id);
    });
  });

  it('ticket ancien retrouvé au-delà de la première page', async () => {
    const server = fakeFiskaly([2], 10);
    const { db } = fakeDb({ ageMs: 48 * HOUR });
    await sign(db);
    server.forgetIdempotency();
    server.addNoise(35, Date.now() + HOUR);
    expect(await sign(db)).toBe('signed');
    expect(
      server.receipts().filter((r) => r.metadata.pos_transaction_id === 'ticket'),
    ).toHaveLength(1);
  });

  it('recherche non concluante : rien n’est créé', async () => {
    const server = fakeFiskaly([], 1);
    const { db } = fakeDb({ ageMs: 48 * HOUR });
    server.addNoise(60, Date.now());
    const out = await signTransaction(db, 'ticket');
    expect(out.status).toBe('pending_signature');
    expect(out.error).toContain('non concluante');
    expect(server.calls.some((c) => c.method === 'POST' && c.path === '/records')).toBe(false);
  });

  it('empreinte différente chez Fiskaly : refusée', async () => {
    const server = fakeFiskaly([2]);
    const { db } = fakeDb({ ageMs: 48 * HOUR });
    await sign(db);
    server.receipts()[0]!.metadata = { pos_transaction_id: 'ticket', pos_hash: 'autre' };
    const out = await signTransaction(db, 'ticket');
    expect(out.status).toBe('pending_signature');
    expect(out.error).toContain('autre empreinte');
  });
});

describe('mise en service de la caisse', () => {
  it.each([
    ['réponse perdue à la création', 1],
    ['réponse perdue à l’activation', 2],
  ])('%s : un seul System', async (_, lost) => {
    const server = fakeFiskaly([lost]);
    const { db, register } = fakeDb({ systemId: null });
    expect(await sign(db)).toBe('pending_signature');
    server.forgetIdempotency();
    expect(await sign(db)).toBe('signed');
    expect(server.systems).toHaveLength(1);
    expect(server.systems[0]!.content.state).toBe('COMMISSIONED');
    expect(register.fiskaly_system_id).toBe(server.systems[0]!.content.id);
  });

  it('identifiant de simulation : remplacé par un vrai System', async () => {
    const server = fakeFiskaly();
    const { db, register } = fakeDb({ systemId: 'mock-system-C1' });
    expect(await sign(db)).toBe('signed');
    expect(register.fiskaly_system_id).toBe(server.systems[0]!.content.id);
  });
});
