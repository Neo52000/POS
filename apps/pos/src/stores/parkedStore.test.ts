import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/events', () => ({ logEvent: vi.fn() }));

import { useCartStore } from '@/stores/cartStore';
import type { CartLine } from '@/stores/cartStore';
import { useCustomerStore } from '@/stores/customerStore';
import { useParkedStore } from '@/stores/parkedStore';
import type { PosCustomer } from '@/types/pos';

const PASSAGE = { id: 'acc-passage', display_name: 'Client de passage' } as PosCustomer;
const CONTACT = { id: 'ct-1', full_name: 'Jeanne Test', phone: '0300000000' };

function line(id: string): CartLine {
  return {
    line_id: id,
    product_id: null,
    ean: null,
    label: `Article ${id}`,
    qty: 1,
    unit_price_ttc_cents: 120,
    discount_cents: 0,
    vat_rate: 20,
  } as unknown as CartLine;
}

beforeEach(() => {
  useParkedStore.setState({ parked: [] });
  useCartStore.getState().restore([], null);
  useCustomerStore.getState().detach();
});

describe('mise en attente et personne de passage', () => {
  it('le rappel rattache la personne de passage au panier', () => {
    useCartStore.getState().restore([line('a')], null);
    useCustomerStore.setState({ account: PASSAGE, passageContact: CONTACT });

    expect(useParkedStore.getState().park()).toBe(true);
    expect(useCustomerStore.getState().passageContact).toBeNull();

    const [parked] = useParkedStore.getState().parked;
    expect(useParkedStore.getState().recall(parked!.id)).toBe(true);
    expect(useCustomerStore.getState().account).toEqual(PASSAGE);
    expect(useCustomerStore.getState().passageContact).toEqual(CONTACT);
  });

  it("un échange ne transmet pas la personne d'un panier à l'autre", () => {
    useCartStore.getState().restore([line('a')], null);
    useParkedStore.getState().park();
    const anonymous = useParkedStore.getState().parked[0]!;

    useCartStore.getState().restore([line('b')], null);
    useCustomerStore.setState({ account: PASSAGE, passageContact: CONTACT });
    useParkedStore.getState().recall(anonymous.id);

    expect(useCustomerStore.getState().account).toBeNull();
    expect(useCustomerStore.getState().passageContact).toBeNull();
    expect(useParkedStore.getState().parked[0]?.passage_contact).toEqual(CONTACT);
  });

  it('un panier mis en attente avant cet ajout reste rappelable', () => {
    useParkedStore.setState({
      parked: [
        {
          id: 'old',
          parked_at: '2026-01-01T00:00:00.000Z',
          lines: [line('a')],
          quote_id: null,
          account: PASSAGE,
          total_ttc_cents: 120,
        },
      ],
    });
    expect(useParkedStore.getState().recall('old')).toBe(true);
    expect(useCustomerStore.getState().passageContact).toBeNull();
  });
});
