import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/supabase', () => ({ getAccessToken: vi.fn(async () => 'jwt') }));

import { callEdge } from './edge';
import { BridgeError, createBridgeClient } from './bridge';

const bridge = createBridgeClient(() => ({ url: 'http://bridge.test', token: 't' }));

/** Réponse dont les en-têtes arrivent mais dont le corps échoue. */
function brokenBody(): Response {
  return new Response(
    new ReadableStream({ start: (c) => c.error(new TypeError('network error')) }),
    { status: 200 },
  );
}

/** Réponse dont le corps n'arrive jamais : seule l'annulation la termine. */
function stalledBody(init?: RequestInit): Response {
  return new Response(
    new ReadableStream({
      start: (c) =>
        init?.signal?.addEventListener('abort', () =>
          c.error(new DOMException('aborted', 'AbortError')),
        ),
    }),
    { status: 200 },
  );
}

describe('lecture du corps de réponse', () => {
  const fetchMock = vi.fn();
  beforeEach(() => vi.stubGlobal('fetch', fetchMock));
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    fetchMock.mockReset();
  });

  it('callEdge : coupure pendant le corps = NETWORK (vente CB remise en file)', async () => {
    fetchMock.mockResolvedValue(brokenBody());
    await expect(callEdge('pos-checkout', {})).rejects.toMatchObject({ code: 'NETWORK' });
  });

  it('callEdge : succès HTTP au JSON illisible = NETWORK, jamais un résultat null', async () => {
    fetchMock.mockResolvedValue(new Response('{"transaction":', { status: 200 }));
    await expect(callEdge('pos-checkout', {})).rejects.toMatchObject({ code: 'NETWORK' });
  });

  it('callEdge : corps bloqué = TIMEOUT', async () => {
    fetchMock.mockImplementation(async (_u: string, init?: RequestInit) => stalledBody(init));
    await expect(callEdge('pos-checkout', {}, 20)).rejects.toMatchObject({ code: 'TIMEOUT' });
  });

  it('pont : coupure pendant le corps = BridgeError', async () => {
    fetchMock.mockResolvedValue(brokenBody());
    await expect(bridge.health()).rejects.toBeInstanceOf(BridgeError);
  });

  it('pont : corps bloqué = délai dépassé', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(async (_u: string, init?: RequestInit) => stalledBody(init));
    const p = expect(bridge.health()).rejects.toThrow('délai dépassé');
    await vi.advanceTimersByTimeAsync(5_000);
    await p;
  });
});

describe('WebSocket /events', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('la fermeture tardive de l’ancien socket ne libère pas le nouveau', () => {
    const sockets: Array<{ onclose?: () => void; close: () => void }> = [];
    vi.stubGlobal(
      'WebSocket',
      class {
        onclose?: () => void;
        close = vi.fn();
        constructor() {
          sockets.push(this);
        }
      },
    );
    bridge.subscribeEvents(() => undefined)();
    const off = bridge.subscribeEvents(() => undefined);
    expect(sockets).toHaveLength(2);
    sockets[0]?.onclose?.();
    const off2 = bridge.subscribeEvents(() => undefined);
    expect(sockets).toHaveLength(2);
    off();
    off2();
    expect(sockets[1]?.close).toHaveBeenCalledTimes(1);
  });
});
