import { afterEach, expect, it, vi } from 'vitest';
import { LiveFiskalyClient } from '../../supabase/functions/_shared/fiskaly/client.ts';
import { ENV, fakeFiskaly, SYSTEM_ID } from './fakeServer';

afterEach(() => vi.unstubAllGlobals());

it('relève les clôtures de la période, toutes pages comprises, sans les tickets', async () => {
  const api = fakeFiskaly([], 2);
  const closing = (n: number, type: string, signed_at: string) =>
    api.records.push({
      content: {
        id: `01890000-0000-7000-8000-00000000000${n}`,
        type,
        state: 'COMPLETED',
        journal: { signature: 's', signed_at },
      },
      metadata: {},
    });
  closing(1, 'CLOSING::DAILY', '2026-12-28T23:59:00+00:00');
  closing(2, 'CLOSING::DAILY', '2026-12-29T23:59:00+00:00');
  closing(3, 'TRANSACTION::RECEIPT', '2026-12-30T10:00:00+00:00');
  closing(4, 'CLOSING::MONTHLY', '2026-12-30T10:00:00+00:00');
  closing(5, 'CLOSING::YEARLY', '2026-12-30T11:00:00+00:00');

  const client = new LiveFiskalyClient(
    ENV.FISKALY_BASE_URL!,
    ENV.FISKALY_API_KEY!,
    ENV.FISKALY_API_SECRET!,
    null,
  );
  const found = await client.listClosings(
    SYSTEM_ID,
    '2026-12-29T00:00:00Z',
    '2026-12-31T00:00:00Z',
  );

  expect(found.map((c) => c.period_type).sort()).toEqual(['annual', 'daily', 'monthly']);
});
