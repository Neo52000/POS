import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { strFromU8, unzipSync } from 'fflate';

type Row = Record<string, unknown>;
const h = vi.hoisted(() => ({
  tables: {} as Record<string, Record<string, unknown>[]>,
  errors: {} as Record<string, { code: string; message: string }>,
  order: [] as string[],
}));

/** PostgREST simulé : 1000 lignes au plus par réponse. */
vi.mock('@/lib/supabase', () => ({
  supabase: {
    from: (table: string) => {
      const tests: ((r: Row) => boolean)[] = [];
      const q = {
        select: () => q,
        eq: (k: string, v: unknown) => (tests.push((r) => r[k] === v), q),
        in: (k: string, vs: unknown[]) => (tests.push((r) => vs.includes(r[k])), q),
        gt: (k: string, v: string) => (tests.push((r) => String(r[k]) > v), q),
        order: () => q,
        limit: async (n: number) => {
          const error = h.errors[table];
          if (error) return { data: null, error };
          const rows = (h.tables[table] ?? [])
            .filter((r) => tests.every((t) => t(r)))
            .sort((a, b) => (String(a.id) < String(b.id) ? -1 : 1));
          return { data: rows.slice(0, Math.min(n, 1000)), error: null };
        },
      };
      return q;
    },
  },
}));
vi.mock('@/lib/events', () => ({
  logEvent: vi.fn(async (type: string, p: Row) => {
    h.order.push(`${type}:${String(p.closing_number)}:${String(p.format)}`);
  }),
}));

import { exportZ1Days, loadZ1Days, pickZ1Target, z1FileName } from '@/lib/z1Export';
import type { Z1Target } from '@/lib/z1Export';

const uuid = (n: number): string => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`;
const register = { id: 'r1', code: 'TEST-01' };

/** Id décroissant quand le numéro monte : l'ordre de lecture ne doit pas décider de l'ordre. */
function closing(n: number, start: string, over: Row = {}): Row {
  return {
    id: uuid(9000 - n),
    register_id: 'r1',
    closing_number: n,
    period_type: 'daily',
    period_start: start,
    period_end: start,
    session_id: uuid(n),
    txn_count: 1,
    first_ticket_number: n,
    last_ticket_number: n,
    total_ht_cents: 1000,
    total_vat_cents: 200,
    total_ttc_cents: 1200,
    vat_breakdown: [],
    payments_breakdown: [{ method: 'cash', amount_cents: 1200, count: 1 }],
    refunds_ttc_cents: 0,
    grand_total_perpetual_cents: 1200 * n,
    hash: 'h'.repeat(64),
    created_at: start,
    ...over,
  };
}
const session = (n: number): Row => ({
  id: uuid(n),
  register_id: 'r1',
  session_number: n,
  opening_float_cents: 10000,
  expected_cash_cents: 11200,
  counted_cash_cents: 11200,
  variance_cents: 0,
});

beforeEach(() => {
  h.order = [];
  h.errors = {};
  h.tables = {
    pos_closings: [
      closing(3, '2026-12-22T14:00:00Z'),
      closing(2, '2026-12-22T08:00:00Z'),
      // 23 h 30 UTC le 20 = 0 h 30 le 21 à Paris.
      closing(1, '2026-12-20T23:30:00Z'),
      closing(4, '2026-12-23T08:00:00Z', { register_id: 'autre' }),
      closing(5, '2026-12-01T08:00:00Z', { period_type: 'monthly' }),
    ],
    pos_sessions: [session(1), session(2), session(3)],
    pos_cash_movements: [
      {
        id: uuid(1),
        session_id: uuid(2),
        kind: 'cash_out',
        amount_cents: '4321',
        reason: 'Essai',
        reference: null,
        created_at: '2026-12-22T09:00:00Z',
      },
    ],
  };
});
afterEach(() => vi.unstubAllGlobals());

describe('loadZ1Days', () => {
  it('regroupe par jour de Paris, dans l’ordre, pour cette caisse et les Z1 seulement', async () => {
    const days = await loadZ1Days(register);
    expect(days.map((d) => [d.date, d.closings.map((c) => c.closing_number)])).toEqual([
      ['2026-12-21', [1]],
      ['2026-12-22', [2, 3]],
    ]);
    expect(days.every((d) => d.reports.every((r) => r.duplicate === true))).toBe(true);
  });

  it('rattache à chaque Z1 les mouvements de sa session', async () => {
    const [, day] = await loadZ1Days(register);
    expect(JSON.stringify(day?.reports[0])).toContain('43,21');
    expect(JSON.stringify(day?.reports[1])).not.toContain('43,21');
  });

  it('lit au-delà de 1000 clôtures', async () => {
    const start = Date.parse('2020-01-01T10:00:00Z');
    h.tables.pos_closings = Array.from({ length: 1203 }, (_, i) =>
      closing(i + 1, new Date(start + i * 86_400_000).toISOString(), { session_id: null }),
    );
    expect(await loadZ1Days(register)).toHaveLength(1203);
  });

  it('tolère une table pas encore créée mais arrête sur toute autre erreur', async () => {
    h.errors = { pos_settlement_additions: { code: 'PGRST205', message: 'absente' } };
    expect(await loadZ1Days(register)).toHaveLength(2);
    h.errors = { pos_deposits: { code: '500', message: 'panne' } };
    await expect(loadZ1Days(register)).rejects.toThrow('panne');
  });

  it('arrête si la session d’un Z1 manque', async () => {
    h.tables.pos_sessions = [session(1), session(2)];
    await expect(loadZ1Days(register)).rejects.toThrow('Z1 n°3');
  });
});

describe('exportZ1Days', () => {
  it('journalise chaque duplicata avant d’écrire le PDF du jour', async () => {
    const target: Z1Target = {
      kind: 'folder',
      write: async (name) => void h.order.push(name),
      finish: async () => void h.order.push('fin'),
    };
    expect(await exportZ1Days(await loadZ1Days(register), register.code, target)).toBe(2);
    expect(h.order).toEqual([
      'reprint:1:pdf',
      'Z1_TEST-01_2026-12-21.pdf',
      'reprint:2:pdf',
      'reprint:3:pdf',
      'Z1_TEST-01_2026-12-22.pdf',
      'fin',
    ]);
  });

  it('écriture en échec : dit combien de PDF sont déjà dans le dossier', async () => {
    let n = 0;
    const target: Z1Target = {
      kind: 'folder',
      write: async () => {
        n += 1;
        if (n === 2) throw new Error('disque plein');
      },
      finish: async () => undefined,
    };
    await expect(exportZ1Days(await loadZ1Days(register), 'TEST-01', target)).rejects.toThrow(
      'disque plein (1 PDF sur 2 écrits)',
    );
  });

  it('neutralise les caractères interdits dans un nom de fichier', () => {
    expect(z1FileName('A/B:1', '2026-12-21')).toBe('Z1_A_B_1_2026-12-21.pdf');
  });
});

describe('pickZ1Target', () => {
  it('annulation du sélecteur : rien', async () => {
    vi.stubGlobal('window', {
      showDirectoryPicker: async () => {
        throw new DOMException('annulé', 'AbortError');
      },
    });
    expect(await pickZ1Target('TEST-01')).toBeNull();
  });

  it('écrit dans le sous-dossier de la caisse', async () => {
    const written: Record<string, number> = {};
    const dir = (path: string): unknown => ({
      getDirectoryHandle: async (n: string) => dir(`${path}${n}/`),
      getFileHandle: async (n: string) => ({
        createWritable: async () => ({
          write: async (b: Uint8Array) => void (written[path + n] = b.length),
          close: async () => undefined,
        }),
      }),
    });
    vi.stubGlobal('window', { showDirectoryPicker: async () => dir('') });
    const target = await pickZ1Target('TEST-01');
    await target?.write('a.pdf', new Uint8Array(3));
    expect(target?.kind).toBe('folder');
    expect(written).toEqual({ 'Z1_TEST-01/a.pdf': 3 });
  });

  it('sans sélecteur : un ZIP contenant le dossier', async () => {
    let blob: Blob | undefined;
    const link = { click: vi.fn(), remove: vi.fn(), href: '', download: '' };
    vi.stubGlobal('window', {});
    vi.stubGlobal('document', { createElement: () => link, body: { appendChild: vi.fn() } });
    vi.stubGlobal('URL', {
      createObjectURL: (b: Blob) => {
        blob = b;
        return 'blob:x';
      },
      revokeObjectURL: vi.fn(),
    });
    const target = await pickZ1Target('TEST-01');
    await target?.write('a.pdf', new Uint8Array([111, 107]));
    await target?.finish();
    expect(link.download).toBe('Z1_TEST-01.zip');
    const bytes = await new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as ArrayBuffer);
      reader.onerror = () => reject(reader.error ?? new Error('lecture'));
      reader.readAsArrayBuffer(blob as Blob);
    });
    const files = unzipSync(new Uint8Array(bytes));
    expect(strFromU8(files['Z1_TEST-01/a.pdf'] as Uint8Array)).toBe('ok');
  });
});
