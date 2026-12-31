import { FiskalyNotConfiguredError } from './config.ts';
import { type FiskalyVatRate, intentionBody, transactionBody } from './format.ts';
import {
  FISKALY_API_VERSION,
  type FiskalyClient,
  type FiskalyClosingRef,
  FiskalyError,
  fiskalyHttpError,
  type FiskalyRegister,
  type FiskalySignature,
  FiskalyUnavailableError,
  type TransactionForSigning,
} from './types.ts';

const REQUEST_TIMEOUT_MS = 8_000;
/** L'idempotence de Fiskaly dure 24 h : au-delà de cet âge, on cherche le ticket avant de le créer. */
const IDEMPOTENCY_SAFE_MS = 23 * 3_600_000;
const DAY_MS = 86_400_000;
const PAGE_SIZE = 100;
const MAX_PAGES = 50;
const POLLS = 3;
const POLL_DELAY_MS = 500;

const CLOSING_TYPES: Record<string, FiskalyClosingRef['period_type']> = {
  'CLOSING::DAILY': 'daily',
  'CLOSING::MONTHLY': 'monthly',
  'CLOSING::YEARLY': 'annual',
};

// deno-lint-ignore no-explicit-any
type Json = Record<string, any>;
interface Resource {
  content: Json;
  metadata: Json;
}

/** Clé d'idempotence stable (forme UUID v4) : la même étape du même ticket donne toujours la même clé. */
async function stableKey(...parts: string[]): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(parts.join('|')));
  const b = new Uint8Array(digest).slice(0, 16);
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const hex = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

function resource(value: unknown): Resource {
  const v = (value ?? {}) as Json;
  return { content: v.content ?? {}, metadata: v.metadata ?? {} };
}

function idOf(r: Resource, what: string): string {
  if (typeof r.content.id !== 'string') throw new FiskalyError(`Fiskaly : ${what} sans identifiant`, 200, r.content);
  return r.content.id;
}

/** Date de création portée par un UUID v7 (48 premiers bits), sinon null. */
function createdAt(id: unknown): number | null {
  return typeof id === 'string' && id[14] === '7' ? parseInt(id.replace('-', '').slice(0, 12), 16) : null;
}

function isRefused(r: Resource): boolean {
  return r.content.state === 'REJECTED' || r.content.state === 'FAILED';
}

function assertAccepted(r: Resource, what: string): void {
  if (!isRefused(r)) return;
  const logs = ((r.content.logs ?? []) as Json[]).map((l) => String(l.message ?? '')).filter(Boolean).join(' ; ');
  throw new FiskalyError(`Fiskaly : ${what} ${r.content.state}${logs ? ` : ${logs}` : ''}`, 200, r.content);
}

/** Client réel, contrat SIGN FR 2026-06-01 (voir types.ts). */
export class LiveFiskalyClient implements FiskalyClient {
  readonly mode = 'live' as const;
  private token: { value: string; expiresAt: number } | null = null;
  private readonly vatRates = new Map<string, FiskalyVatRate[]>();

  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
    private readonly apiSecret: string,
    private readonly locationId: string | null = null,
  ) {}

  async auth(): Promise<void> {
    if (this.token && Date.now() < this.token.expiresAt - 60_000) return;
    const res = resource(
      await this.request('POST', '/tokens', {
        body: { content: { type: 'API_KEY', key: this.apiKey, secret: this.apiSecret } },
      }),
    );
    const a: Json = res.content.authentication ?? {};
    // Le corps n'est pas joint à l'erreur : il peut contenir un jeton.
    if (typeof a.bearer !== 'string') throw new FiskalyUnavailableError('Fiskaly : réponse sans jeton');
    const expiresAt = Date.parse(String(a.expires_at));
    this.token = { value: a.bearer, expiresAt: Number.isNaN(expiresAt) ? Date.now() + 300_000 : expiresAt };
  }

  async commissionSystem(register: FiskalyRegister): Promise<string> {
    if (!this.locationId) {
      throw new FiskalyNotConfiguredError('mise en service de la caisse sans FISKALY_LOCATION_ID');
    }
    // Recherche d'abord : une création dont la réponse s'est perdue ne doit pas donner un second System.
    let system: Resource | undefined;
    for await (const page of this.pages(`/systems?location_id=${encodeURIComponent(this.locationId)}`)) {
      if (page === 'capped') throw new FiskalyError('Fiskaly : trop de Systems, recherche non concluante');
      system = page.find((s) => s.metadata.pos_register_id === register.id && s.content.state !== 'DECOMMISSIONED');
      if (system) break;
    }
    system ??= resource(
      await this.call('POST', '/systems', {
        content: {
          type: 'FISCAL_DEVICE',
          location: { id: this.locationId },
          producer: { type: 'MPN', number: register.code, details: { name: register.label || register.code } },
          software: register.software ?? { name: 'Ma Papeterie POS', version: '1' },
        },
        metadata: { pos_register_id: register.id, pos_register: register.code },
      }, await stableKey('system', this.locationId, register.id)),
    );
    const id = idOf(system, 'System');
    if (system.content.state === 'COMMISSIONED') return id;
    const done = resource(
      await this.call('PATCH', `/systems/${id}`, { content: { state: 'COMMISSIONED' } }, await stableKey('commission', id)),
    );
    if (done.content.state !== 'COMMISSIONED') {
      throw new FiskalyError(`Fiskaly : System ${id} non mis en service (${done.content.state})`, 200, done.content);
    }
    return id;
  }

  async createTransactionRecord(systemId: string, tx: TransactionForSigning): Promise<FiskalySignature> {
    let intention: Resource | null = null;
    if (Date.now() - Date.parse(tx.business_at) > IDEMPOTENCY_SAFE_MS) {
      const known = await this.findTicket(systemId, tx);
      if (known.transaction) return this.toSignature(known.transaction, tx);
      intention = known.intention;
    }
    // Avant l'intention : un taux inconnu ne doit pas laisser une intention sans suite.
    const rates = await this.ratesOf(systemId);
    transactionBody('', tx, rates);
    if (!intention) {
      intention = resource(
        await this.call('POST', '/records', intentionBody(systemId, tx), await stableKey(systemId, tx.id, 'intention')),
      );
      this.assertSameTicket(intention, tx);
      assertAccepted(intention, 'intention');
    }
    const body = transactionBody(idOf(intention, 'intention'), tx, rates);
    const created = resource(
      await this.call('POST', '/records', body, await stableKey(systemId, tx.id, 'transaction')),
    );
    return this.toSignature(created, tx);
  }

  async getRecord(_systemId: string, recordId: string): Promise<unknown> {
    return await this.call('GET', `/records/${encodeURIComponent(recordId)}`);
  }

  async listClosings(systemId: string, from: string, to: string): Promise<FiskalyClosingRef[]> {
    const out: FiskalyClosingRef[] = [];
    const types = Object.keys(CLOSING_TYPES).join(',');
    for await (const page of this.pages(`/records?system_id=${encodeURIComponent(systemId)}&type=${types}`)) {
      if (page === 'capped') throw new FiskalyError('Fiskaly : trop de clôtures, relevé incomplet');
      for (const { content } of page) {
        const period = CLOSING_TYPES[String(content.type)];
        const signedAt = content.journal?.signed_at ?? null;
        const at = signedAt ? Date.parse(signedAt) : createdAt(content.id);
        if (!period || (at !== null && (at < Date.parse(from) || at > Date.parse(to)))) continue;
        out.push({ closing_id: String(content.id), period_type: period, signed_at: signedAt, raw: content });
      }
    }
    return out;
  }

  // ---------------------------------------------------------------------------

  /** Taux du System, relus à chaque démarrage de la fonction. */
  private async ratesOf(systemId: string): Promise<FiskalyVatRate[]> {
    const hit = this.vatRates.get(systemId);
    if (hit) return hit;
    const { content } = resource(await this.call('GET', `/systems/${encodeURIComponent(systemId)}`));
    if (!Array.isArray(content.vat_rates) || content.vat_rates.length === 0) {
      throw new FiskalyError(`Fiskaly : System ${systemId} sans taux de TVA`, 200, content);
    }
    this.vatRates.set(systemId, content.vat_rates);
    return content.vat_rates;
  }

  /**
   * Cherche un ticket déjà transmis. L'API ne filtre ni par date ni par metadata : on parcourt les
   * enregistrements du System. Une recherche non concluante est une erreur, jamais une création à
   * l'aveugle, qui signerait deux fois le ticket.
   */
  private async findTicket(systemId: string, tx: TransactionForSigning) {
    const found: { intention: Resource | null; transaction: Resource | null } = { intention: null, transaction: null };
    const types = 'INTENTION::TRANSACTION,TRANSACTION::RECEIPT,TRANSACTION::CORRECTION';
    const oldest = Date.parse(tx.business_at) - DAY_MS;
    let previous = Infinity;
    let descending = true;
    for await (const page of this.pages(`/records?system_id=${encodeURIComponent(systemId)}&type=${types}`)) {
      if (page === 'capped') {
        throw new FiskalyError(`Fiskaly : recherche du ticket ${tx.ticket_code} non concluante`);
      }
      for (const r of page) {
        const at = createdAt(r.content.id);
        if (at === null || at > previous) descending = false;
        else previous = at;
        if (r.metadata.pos_transaction_id !== tx.id || isRefused(r)) continue;
        this.assertSameTicket(r, tx);
        if (String(r.content.type).startsWith('INTENTION')) found.intention ??= r;
        else found.transaction ??= r;
      }
      if (found.transaction) break;
      // Du plus récent au plus ancien : rien d'utile avant la vente.
      if (descending && previous < oldest) break;
    }
    return found;
  }

  private assertSameTicket(r: Resource, tx: TransactionForSigning): void {
    const known = r.metadata.pos_hash;
    if (known !== undefined && known !== tx.hash) {
      throw new FiskalyError(`Enregistrement Fiskaly ${r.content.id} signé avec une autre empreinte`, 409, r.content);
    }
  }

  private async toSignature(first: Resource, tx: TransactionForSigning): Promise<FiskalySignature> {
    let r = first;
    this.assertSameTicket(r, tx);
    const id = idOf(r, 'transaction');
    for (let i = 0; i < POLLS && r.content.state === 'ACCEPTED'; i++) {
      await new Promise((done) => setTimeout(done, POLL_DELAY_MS));
      r = resource(await this.getRecord('', id));
    }
    assertAccepted(r, 'transaction');
    if (r.content.state === 'ACCEPTED') {
      throw new FiskalyUnavailableError(`Fiskaly : signature de ${tx.ticket_code} encore en cours`, 200, r.content);
    }
    const journal: Json = r.content.journal ?? {};
    if (r.content.state !== 'COMPLETED' || !journal.signature) {
      throw new FiskalyError(`Fiskaly : enregistrement ${id} sans signature`, 200, r.content);
    }
    return {
      record_id: id,
      signature: String(journal.signature),
      signed_at: String(journal.signed_at ?? ''),
      raw: { content: r.content, metadata: r.metadata },
    };
  }

  /** Pages d'une liste, puis `capped` si la limite est atteinte avant la dernière. */
  private async *pages(path: string): AsyncGenerator<Resource[] | 'capped'> {
    let token: string | undefined;
    for (let i = 0; i < MAX_PAGES; i++) {
      const next = token ? `&token=${encodeURIComponent(token)}` : '';
      const res = (await this.call('GET', `${path}&limit=${PAGE_SIZE}${next}`)) as Json;
      if (!Array.isArray(res?.results)) throw new FiskalyError('Fiskaly : liste illisible', 200, res);
      yield res.results.map(resource);
      token = res.pagination?.token;
      if (!token) return;
    }
    yield 'capped';
  }

  private async call(method: string, path: string, body?: unknown, idempotencyKey?: string): Promise<unknown> {
    await this.auth();
    try {
      return await this.request(method, path, { body, idempotencyKey, bearer: this.token!.value });
    } catch (e) {
      // Jeton refusé : le prochain essai en demandera un autre.
      if (e instanceof FiskalyError && e.status === 401) this.token = null;
      throw e;
    }
  }

  private async request(
    method: string,
    path: string,
    opts: { body?: unknown; idempotencyKey?: string; bearer?: string },
  ): Promise<unknown> {
    const headers: Record<string, string> = { Accept: 'application/json', 'X-Api-Version': FISKALY_API_VERSION };
    if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers['X-Idempotency-Key'] = opts.idempotencyKey ?? crypto.randomUUID();
    }
    if (opts.bearer) headers.Authorization = `Bearer ${opts.bearer}`;
    const what = `Fiskaly ${method} ${path.split('?')[0]}`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
    try {
      const res = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers,
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        signal: ctrl.signal,
      });
      const text = await res.text();
      let parsed: unknown = null;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        parsed = { raw: text.slice(0, 500) };
      }
      if (!res.ok) {
        const detail = (parsed as Json | null)?.message;
        const message = `${what} → ${res.status}${typeof detail === 'string' ? ` : ${detail.slice(0, 300)}` : ''}`;
        // 409 : la même demande est encore en cours de traitement.
        if (res.status === 409) throw new FiskalyUnavailableError(message, 409, parsed);
        throw fiskalyHttpError(message, res.status, parsed);
      }
      return parsed;
    } catch (e) {
      if (e instanceof FiskalyError) throw e;
      throw new FiskalyUnavailableError(`${what} : ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      clearTimeout(timer);
    }
  }
}
