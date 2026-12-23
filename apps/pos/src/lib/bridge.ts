import type { ReportPayload, TicketPayload } from '@pos/core';
import { env } from '@/lib/env';
import { useSettingsStore } from '@/stores/settingsStore';

/** SPEC §8 — API du pont TPE local. */
export interface BridgeHealth {
  ok: boolean;
  version: string;
  /** `timeout_ms` : durée maximale d'un paiement côté pont (pont ≥ 0.2.2). */
  tpe: { host?: string; port?: number; reachable: boolean; timeout_ms?: number };
  /** `command_set` / `width` : pont ≥ 0.2 (Star mPOP 58 mm = 32 colonnes). */
  printer: { type: string; reachable: boolean; command_set?: 'escpos' | 'star'; width?: number };
  simulate: boolean;
}

export type BridgePaymentStatus = 'approved' | 'declined' | 'timeout' | 'error' | 'busy';

export interface BridgePaymentRequest {
  txn_id: string;
  amount_cents: number;
  kind: 'debit' | 'credit';
}

export interface BridgePaymentResult {
  status: BridgePaymentStatus;
  code?: string;
  tpe_raw?: Record<string, string>;
  request_frame?: string;
  response_frame?: string;
  duration_ms: number;
}

export type BridgePaymentPhase = 'connecting' | 'sent' | 'waiting' | 'done';

export interface BridgeEvent {
  type: 'payment';
  txn_id: string;
  phase: BridgePaymentPhase;
  result?: BridgePaymentResult;
}

export class BridgeError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
    public override readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'BridgeError';
  }
}

/** Suivi d'un paiement (`GET /payment/:txn_id`, pont ≥ 0.2.2). */
export type BridgePaymentLookup =
  { state: 'pending' } | { state: 'done'; result: BridgePaymentResult };

export interface BridgeClient {
  health(): Promise<BridgeHealth>;
  pay(req: BridgePaymentRequest): Promise<BridgePaymentResult>;
  /** État d'un paiement déjà lancé ; `null` : inconnu du pont, ou pont antérieur à 0.2.2. */
  paymentStatus(txnId: string): Promise<BridgePaymentLookup | null>;
  cancelPayment(txnId: string): Promise<{ ok: boolean }>;
  print(ticket: TicketPayload): Promise<{ ok: boolean }>;
  /** Lecture X / clôtures Z (SPEC §13), `POST /print/report`. */
  printReport(report: ReportPayload): Promise<{ ok: boolean }>;
  openDrawer(reason: string): Promise<{ ok: boolean }>;
  /** Abonnement au flux WS `/events` (reconnexion automatique). Retourne la fonction de désabonnement. */
  subscribeEvents(cb: (event: BridgeEvent) => void): () => void;
}

export interface BridgeConfig {
  url: string;
  token: string;
}

/**
 * Attente d'un paiement : toujours plus longue que celle du pont, sinon la caisse abandonne
 * alors que le client peut encore être débité. Le pont annonce sa durée dans `/health` ; à défaut
 * (pont < 0.2.2), on prend le maximum que sa configuration autorise (600 s + 60 s de connexion).
 */
export const BRIDGE_MAX_PAYMENT_MS = 660_000;
export const PAYMENT_MARGIN_MS = 15_000;
const DEFAULT_TIMEOUT_MS = 8_000;

/** Le pont répond `{ error: { code, message } }`. */
function errorMessage(body: unknown): string | null {
  if (!body || typeof body !== 'object' || !('error' in body)) return null;
  const { error } = body as { error: unknown };
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object' && 'message' in error)
    return String((error as { message: unknown }).message);
  return null;
}

export function createBridgeClient(getConfig: () => BridgeConfig): BridgeClient {
  const base = (): string => getConfig().url.replace(/\/+$/, '');

  let bridgePaymentMs: number | null = null;

  async function request<T>(
    path: string,
    init: { method?: string; body?: unknown; timeoutMs?: number; auth?: boolean } = {},
  ): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), init.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (init.body !== undefined) headers['Content-Type'] = 'application/json';
    if (init.auth !== false) headers['X-Bridge-Token'] = getConfig().token;
    let res: Response;
    let text: string;
    try {
      res = await fetch(`${base()}${path}`, {
        method: init.method ?? (init.body !== undefined ? 'POST' : 'GET'),
        headers,
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
        signal: controller.signal,
      });
      text = await res.text();
    } catch (e) {
      const aborted = e instanceof DOMException && e.name === 'AbortError';
      throw new BridgeError(
        aborted ? 'Pont TPE : délai dépassé' : 'Pont TPE injoignable',
        undefined,
        e,
      );
    } finally {
      clearTimeout(timer);
    }
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    if (!res.ok) {
      // 409 sur /payment = { status: 'busy' } : renvoyé tel quel à l'appelant.
      if (res.status === 409 && body && typeof body === 'object' && 'status' in body)
        return body as T;
      const msg = errorMessage(body) ?? `Pont TPE : HTTP ${res.status}`;
      throw new BridgeError(
        res.status === 401 ? 'Pont TPE : jeton invalide' : msg,
        res.status,
        body,
      );
    }
    return body as T;
  }

  // --- WebSocket /events, partagé entre abonnés, reconnexion avec backoff ---
  const listeners = new Set<(event: BridgeEvent) => void>();
  let socket: WebSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let backoff = 1000;
  let closedByUs = false;

  function wsUrl(): string {
    const cfg = getConfig();
    const u = new URL(cfg.url);
    u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
    u.pathname = `${u.pathname.replace(/\/+$/, '')}/events`;
    if (cfg.token) u.searchParams.set('token', cfg.token);
    return u.toString();
  }

  function connect(): void {
    if (socket || listeners.size === 0 || typeof WebSocket === 'undefined') return;
    closedByUs = false;
    let ws: WebSocket;
    try {
      ws = new WebSocket(wsUrl());
    } catch {
      scheduleReconnect();
      return;
    }
    socket = ws;
    ws.onopen = () => {
      backoff = 1000;
    };
    ws.onmessage = (msg) => {
      try {
        const data = JSON.parse(String(msg.data)) as BridgeEvent;
        if (data && data.type === 'payment') for (const l of listeners) l(data);
      } catch {
        // message non JSON ignoré
      }
    };
    ws.onclose = () => {
      // Fermeture tardive d'un socket déjà remplacé.
      if (socket !== ws) return;
      socket = null;
      if (!closedByUs) scheduleReconnect();
    };
    ws.onerror = () => {
      ws.close();
    };
  }

  function scheduleReconnect(): void {
    if (reconnectTimer || listeners.size === 0) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      backoff = Math.min(backoff * 2, 15_000);
      connect();
    }, backoff);
  }

  function disconnect(): void {
    closedByUs = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    socket?.close();
    socket = null;
  }

  return {
    health: async () => {
      const health = await request<BridgeHealth>('/health', { auth: false, timeoutMs: 4000 });
      const ms = health?.tpe?.timeout_ms;
      bridgePaymentMs = typeof ms === 'number' && ms > 0 ? ms : null;
      return health;
    },
    pay: (req) =>
      request<BridgePaymentResult>('/payment', {
        body: req,
        timeoutMs: (bridgePaymentMs ?? BRIDGE_MAX_PAYMENT_MS) + PAYMENT_MARGIN_MS,
      }),
    paymentStatus: async (txnId) => {
      try {
        return await request<BridgePaymentLookup>(`/payment/${encodeURIComponent(txnId)}`, {
          timeoutMs: 4000,
        });
      } catch (e) {
        if (e instanceof BridgeError && e.status === 404) return null;
        throw e;
      }
    },
    cancelPayment: (txn_id) => request<{ ok: boolean }>('/payment/cancel', { body: { txn_id } }),
    print: (ticket) => request<{ ok: boolean }>('/print', { body: ticket, timeoutMs: 15_000 }),
    printReport: (report) =>
      request<{ ok: boolean }>('/print/report', { body: report, timeoutMs: 15_000 }),
    openDrawer: (reason) => request<{ ok: boolean }>('/drawer/open', { body: { reason } }),
    subscribeEvents: (cb) => {
      listeners.add(cb);
      connect();
      return () => {
        listeners.delete(cb);
        if (listeners.size === 0) disconnect();
      };
    },
  };
}

async function buildBridge(): Promise<BridgeClient> {
  if (env.e2eMock) {
    const { createMockBridge } = await import('./mocks/mockBridge');
    return createMockBridge();
  }
  return createBridgeClient(() => {
    const s = useSettingsStore.getState();
    return { url: s.bridgeUrl || env.bridgeUrlDefault, token: s.bridgeToken };
  });
}

/** Client du pont (lit l'URL et le jeton dans les réglages locaux à chaque appel). */
export const bridge: BridgeClient = await buildBridge();
