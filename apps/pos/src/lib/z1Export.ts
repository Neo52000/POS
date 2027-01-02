import type { ReportPayload } from '@pos/core';
import { logEvent } from '@/lib/events';
import { businessDate } from '@/lib/format';
import { reportsToPdf } from '@/lib/reportPdf';
import { closingReport } from '@/lib/reports';
import { supabase } from '@/lib/supabase';
import type {
  PosCashMovement,
  PosClosing,
  PosDeposit,
  PosPaymentAmountCorrection,
  PosPaymentCorrection,
  PosRegister,
  PosSession,
  PosSettlementAddition,
} from '@/types/pos';

/**
 * Export de tous les Z1 d'une caisse : un PDF par jour dans un dossier. Lecture seule, chaque Z1
 * sort en DUPLICATA et laisse un événement `reprint`, comme une réimpression.
 */

const PAGE = 1000;
/** `in.(…)` par lots : longueur d'URL de PostgREST. */
const ID_CHUNK = 100;
/** Table absente : PWA publiée avant la migration. Rien n'a pu y être écrit. */
const MISSING_TABLE_CODES = ['PGRST205', '42P01'];

/**
 * Lit toutes les lignes par id croissant jusqu'à une page vide (PostgREST plafonne chaque
 * réponse). Lève à la première erreur : un rapport incomplet ne doit jamais sortir.
 */
async function readAll<T extends { id: string }>(
  table: string,
  narrow: { eq?: Record<string, string>; in?: [string, readonly string[]] },
  optional = false,
): Promise<T[]> {
  const rows: T[] = [];
  let after = '00000000-0000-0000-0000-000000000000';
  for (;;) {
    let query = supabase.from(table).select('*');
    for (const [column, value] of Object.entries(narrow.eq ?? {})) query = query.eq(column, value);
    if (narrow.in) query = query.in(narrow.in[0], [...narrow.in[1]]);
    const { data, error } = await query.gt('id', after).order('id').limit(PAGE);
    if (error) {
      if (optional && MISSING_TABLE_CODES.includes(error.code)) return [];
      throw new Error(error.message);
    }
    const page = (data ?? []) as unknown as T[];
    const last = page[page.length - 1];
    if (!last) return rows;
    rows.push(...page);
    after = last.id;
  }
}

async function readBySession<T extends { id: string; session_id: string }>(
  table: string,
  sessionIds: readonly string[],
  optional = false,
): Promise<Map<string, T[]>> {
  const bySession = new Map<string, T[]>();
  for (let i = 0; i < sessionIds.length; i += ID_CHUNK) {
    const chunk = sessionIds.slice(i, i + ID_CHUNK);
    for (const r of await readAll<T>(table, { in: ['session_id', chunk] }, optional)) {
      bySession.set(r.session_id, [...(bySession.get(r.session_id) ?? []), r]);
    }
  }
  return bySession;
}

const byCreation = <T extends { created_at: string }>(rows: T[] | undefined): T[] =>
  [...(rows ?? [])].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
const bySeq = <T extends { seq: number }>(rows: T[] | undefined): T[] =>
  (rows ?? []).map((r) => ({ ...r, seq: Number(r.seq) })).sort((a, b) => a.seq - b.seq);
const withAmount = <T extends { amount_cents: number }>(rows: T[]): T[] =>
  rows.map((r) => ({ ...r, amount_cents: Number(r.amount_cents) }));

export interface Z1Day {
  /** Jour de Paris de l'ouverture de la session (AAAA-MM-JJ). */
  date: string;
  /** Z1 du jour, par numéro : deux sessions le même jour donnent deux Z1. */
  closings: PosClosing[];
  reports: ReportPayload[];
}

/** Lit tous les Z1 de la caisse et reconstruit leurs rapports, regroupés par jour. */
export async function loadZ1Days(register: Pick<PosRegister, 'id' | 'code'>): Promise<Z1Day[]> {
  const closings = (
    await readAll<PosClosing>('pos_closings', {
      eq: { register_id: register.id, period_type: 'daily' },
    })
  ).sort((a, b) => Number(a.closing_number) - Number(b.closing_number));
  const ids = [...new Set(closings.flatMap((c) => (c.session_id ? [c.session_id] : [])))];

  const sessions = new Map<string, PosSession>();
  for (let i = 0; i < ids.length; i += ID_CHUNK) {
    const rows = await readAll<PosSession>('pos_sessions', {
      in: ['id', ids.slice(i, i + ID_CHUNK)],
    });
    for (const s of rows) sessions.set(s.id, s);
  }
  const [movements, deposits, corrections, amountCorrections, additions] = await Promise.all([
    readBySession<PosCashMovement>('pos_cash_movements', ids),
    readBySession<PosDeposit>('pos_deposits', ids),
    readBySession<PosPaymentCorrection>('pos_payment_corrections', ids, true),
    readBySession<PosPaymentAmountCorrection>('pos_payment_amount_corrections', ids, true),
    readBySession<PosSettlementAddition>('pos_settlement_additions', ids, true),
  ]);

  const days = new Map<string, Z1Day>();
  for (const closing of closings) {
    const sid = closing.session_id ?? '';
    const session = sessions.get(sid) ?? null;
    if (closing.session_id && !session) {
      throw new Error(`Session du Z1 n°${closing.closing_number} illisible : export arrêté`);
    }
    const report = closingReport(closing, {
      registerCode: register.code,
      session,
      duplicate: true,
      movements: withAmount(byCreation(movements.get(sid))),
      deposits: withAmount(byCreation(deposits.get(sid))),
      corrections: withAmount(bySeq(corrections.get(sid))),
      amountCorrections: bySeq(amountCorrections.get(sid)).map((c) => ({
        ...c,
        from_amount_cents: Number(c.from_amount_cents),
        to_amount_cents: Number(c.to_amount_cents),
      })),
      additions: withAmount(bySeq(additions.get(sid))),
    });
    const date = businessDate(closing.period_start);
    const day = days.get(date) ?? { date, closings: [], reports: [] };
    day.closings.push(closing);
    day.reports.push(report);
    days.set(date, day);
  }
  return [...days.values()].sort((a, b) => a.date.localeCompare(b.date));
}

const safeName = (s: string): string => s.replace(/[^A-Za-z0-9_-]+/g, '_');
export const z1FolderName = (registerCode: string): string => `Z1_${safeName(registerCode)}`;
/** Nom stable par jour : relancer l'export remplace le fichier au lieu d'en ajouter un. */
export const z1FileName = (registerCode: string, date: string): string =>
  `Z1_${safeName(registerCode)}_${date}.pdf`;

/** Destination des fichiers : dossier choisi par l'utilisateur, ou ZIP téléchargé. */
export interface Z1Target {
  kind: 'folder' | 'zip';
  write(fileName: string, content: Uint8Array): Promise<void>;
  finish(): Promise<void>;
}

type PickerWindow = Window & {
  showDirectoryPicker?: (opts: {
    id?: string;
    mode?: 'read' | 'readwrite';
  }) => Promise<FileSystemDirectoryHandle>;
};

/**
 * Demande le dossier. À appeler en premier dans le clic : le navigateur refuse le sélecteur
 * après une attente réseau. `null` si l'utilisateur annule. Navigateur sans sélecteur de
 * dossier (Firefox, Safari) : un ZIP contenant le même dossier.
 */
export async function pickZ1Target(registerCode: string): Promise<Z1Target | null> {
  const folder = z1FolderName(registerCode);
  const pick = (window as PickerWindow).showDirectoryPicker;
  if (!pick) return zipTarget(folder);
  let root: FileSystemDirectoryHandle;
  try {
    root = await pick.call(window, { id: 'pos-z1', mode: 'readwrite' });
  } catch (e) {
    if (e instanceof DOMException && e.name === 'AbortError') return null;
    throw e;
  }
  const dir = await root.getDirectoryHandle(folder, { create: true });
  return {
    kind: 'folder',
    write: async (fileName, content) => {
      const file = await dir.getFileHandle(fileName, { create: true });
      const out = await file.createWritable();
      try {
        await out.write(content as Uint8Array<ArrayBuffer>);
      } catch (e) {
        await out.abort().catch(() => undefined);
        throw e;
      }
      await out.close();
    },
    finish: async () => undefined,
  };
}

function zipTarget(folder: string): Z1Target {
  const files: Record<string, Uint8Array> = {};
  return {
    kind: 'zip',
    write: async (fileName, content) => {
      files[`${folder}/${fileName}`] = content;
    },
    finish: async () => {
      const { zipSync } = await import('fflate');
      const zip = zipSync(files) as Uint8Array<ArrayBuffer>;
      const url = URL.createObjectURL(new Blob([zip], { type: 'application/zip' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `${folder}.zip`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    },
  };
}

/** Écrit un PDF par jour. Renvoie le nombre de fichiers. */
export async function exportZ1Days(
  days: readonly Z1Day[],
  registerCode: string,
  target: Z1Target,
  onProgress: (done: number, total: number) => void = () => undefined,
): Promise<number> {
  let done = 0;
  for (const day of days) {
    onProgress(done, days.length);
    const numbers = day.closings.map((c) => c.closing_number).join(', ');
    const pdf = reportsToPdf(day.reports, `Z1 n°${numbers} du ${day.date} (${registerCode})`);
    // Duplicata tracé avant de sortir, comme une réimpression.
    for (const c of day.closings) {
      await logEvent('reprint', {
        document: 'closing',
        closing_id: c.id,
        closing_number: c.closing_number,
        period_type: c.period_type,
        format: 'pdf',
      });
    }
    try {
      await target.write(z1FileName(registerCode, day.date), pdf);
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      throw new Error(`${reason} (${done} PDF sur ${days.length} écrits)`);
    }
    done += 1;
  }
  await target.finish();
  return done;
}
