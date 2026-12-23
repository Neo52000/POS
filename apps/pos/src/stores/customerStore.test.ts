import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/events', () => ({ logEvent: vi.fn(async () => undefined) }));
vi.mock('@/lib/edge', () => ({
  edge: { resolvePrices: vi.fn() },
}));

import { edge } from '@/lib/edge';
import { useCartStore } from './cartStore';
import { useCustomerStore } from './customerStore';
import type { PosCustomer, PosProduct, ResolvedPrice } from '@/types/pos';

const BIC: PosProduct = {
  id: 'a0000000-0000-4000-8000-000000000001',
  name: 'Stylo BIC',
  brand: 'BIC',
  ean: '3086123101227',
  image_url: null,
  price_ttc_cents: 120,
  price_ht_cents: 100,
  vat_rate: 20,
  eco_tax_cents: 0,
  stock_boutique: 5,
  pos_price_tiers: null,
};
const CAHIER: PosProduct = {
  ...BIC,
  id: 'a0000000-0000-4000-8000-000000000004',
  name: 'Cahier',
  price_ttc_cents: 245,
};

const MAIRIE: PosCustomer = {
  id: 'c0000000-0000-4000-8000-000000000001',
  display_name: 'Mairie de Chaumont',
  company_name: 'Mairie de Chaumont',
  siret: null,
  vat_number: null,
  kind: 'company',
  customer_type: 'collectivite',
  payment_terms_days: 30,
  pricing_rules_count: 2,
  open_quotes_count: 0,
  revenue_ttc_12m: null,
  email: null,
  phone: null,
};

function resolved(product_id: string, ttc: number, rule: string | null, qty = 1): ResolvedPrice {
  return {
    product_id,
    qty,
    unit_price_ht_cents: Math.round(ttc / 1.2),
    unit_price_ttc_cents: ttc,
    vat_rate: 20,
    rule_id: rule,
    rule_scope: rule ? 'product' : null,
    rule_mode: rule ? 'percent' : null,
    rule_value: rule ? 10 : null,
    public_price_ht_cents: 100,
  };
}

describe('customerStore.attach', () => {
  beforeEach(() => {
    useCartStore.setState({ lines: [], quote_id: null });
    useCustomerStore.setState({
      account: null,
      pricing: {},
      quotes: [],
      resolving: false,
      pendingLines: 0,
      error: null,
    });
    useCartStore.getState().setLocked(false);
    vi.mocked(edge.resolvePrices).mockReset();
  });

  it('appelle pos-resolve-prices avec les lignes du panier et réapplique les prix', async () => {
    const cart = useCartStore.getState();
    cart.addProduct(BIC, { qty: 2 });
    cart.addProduct(CAHIER);
    vi.mocked(edge.resolvePrices).mockResolvedValueOnce([
      resolved(BIC.id, 108, 'e0000000-0000-4000-8000-000000000001', 2),
      resolved(CAHIER.id, 245, null),
    ]);

    await useCustomerStore.getState().attach(MAIRIE);

    expect(edge.resolvePrices).toHaveBeenCalledWith(MAIRIE.id, [
      { product_id: BIC.id, qty: 2 },
      { product_id: CAHIER.id, qty: 1 },
    ]);
    const lines = useCartStore.getState().lines;
    expect(lines[0]?.unit_price_ttc_cents).toBe(108);
    expect(lines[0]?.pricing_rule_id).toBe('e0000000-0000-4000-8000-000000000001');
    expect(lines[0]?.public_price_ttc_cents).toBe(120);
    expect(lines[1]?.unit_price_ttc_cents).toBe(245);
    expect(lines[1]?.pricing_rule_id).toBeNull();
    expect(useCustomerStore.getState().pricing[BIC.id]?.rule_id).toBe(
      'e0000000-0000-4000-8000-000000000001',
    );
    expect(useCustomerStore.getState().resolving).toBe(false);
  });

  it('résout le prix à chaque ajout quand un client est attaché', async () => {
    vi.mocked(edge.resolvePrices).mockResolvedValue([
      resolved(BIC.id, 108, 'e0000000-0000-4000-8000-000000000001'),
    ]);
    await useCustomerStore.getState().attach(MAIRIE);
    expect(edge.resolvePrices).not.toHaveBeenCalled(); // panier vide : pas d'appel
    useCartStore.getState().addProduct(BIC);
    await vi.waitFor(() => {
      expect(useCartStore.getState().lines[0]?.unit_price_ttc_cents).toBe(108);
    });
    expect(edge.resolvePrices).toHaveBeenCalledWith(MAIRIE.id, [{ product_id: BIC.id, qty: 1 }]);
  });

  it('detach restaure les prix publics', async () => {
    useCartStore.getState().addProduct(BIC);
    vi.mocked(edge.resolvePrices).mockResolvedValueOnce([
      resolved(BIC.id, 108, 'e0000000-0000-4000-8000-000000000001'),
    ]);
    await useCustomerStore.getState().attach(MAIRIE);
    expect(useCartStore.getState().lines[0]?.unit_price_ttc_cents).toBe(108);
    useCustomerStore.getState().detach();
    expect(useCustomerStore.getState().account).toBeNull();
    expect(useCartStore.getState().lines[0]?.unit_price_ttc_cents).toBe(120);
    expect(useCartStore.getState().lines[0]?.pricing_rule_id).toBeNull();
  });

  it('remonte une erreur sans casser le panier', async () => {
    useCartStore.getState().addProduct(BIC);
    vi.mocked(edge.resolvePrices).mockRejectedValueOnce(new Error('NETWORK'));
    await useCustomerStore.getState().attach(MAIRIE);
    expect(useCustomerStore.getState().error).toBe('NETWORK');
    expect(useCustomerStore.getState().account?.id).toBe(MAIRIE.id);
    expect(useCartStore.getState().lines[0]?.unit_price_ttc_cents).toBe(120);
  });

  it('ignore une réponse tarifaire périmée (quantité modifiée entre-temps)', async () => {
    await useCustomerStore.getState().attach(MAIRIE); // panier vide : aucun appel
    let releaseFirst: (v: ResolvedPrice[]) => void = () => undefined;
    vi.mocked(edge.resolvePrices)
      .mockImplementationOnce(() => new Promise((r) => (releaseFirst = r)))
      .mockResolvedValueOnce([resolved(BIC.id, 96, 'rule-qty-10', 10)]);
    const line = useCartStore.getState().addProduct(BIC); // requête 1 (qty 1)
    expect(useCustomerStore.getState().pendingLines).toBe(1);
    useCartStore.getState().setQty(line.key, 10); // requête 2 (qty 10)
    await vi.waitFor(() => expect(useCartStore.getState().lines[0]?.unit_price_ttc_cents).toBe(96));
    releaseFirst([resolved(BIC.id, 108, 'rule-qty-1', 1)]);
    await vi.waitFor(() => expect(useCustomerStore.getState().pendingLines).toBe(0));
    expect(useCartStore.getState().lines[0]?.unit_price_ttc_cents).toBe(96);
  });

  it('ne modifie pas les prix pendant un encaissement (panier verrouillé)', async () => {
    useCartStore.getState().addProduct(BIC);
    useCartStore.getState().setLocked(true);
    vi.mocked(edge.resolvePrices).mockResolvedValueOnce([resolved(BIC.id, 108, 'rule')]);
    await useCustomerStore.getState().attach(MAIRIE);
    expect(useCartStore.getState().lines[0]?.unit_price_ttc_cents).toBe(120);
  });

  it('ne remplace jamais un prix forcé à la main', async () => {
    const line = useCartStore.getState().addProduct(BIC);
    useCartStore.getState().setUnitPrice(line.key, 100);
    vi.mocked(edge.resolvePrices).mockResolvedValue([resolved(BIC.id, 108, 'rule')]);
    await useCustomerStore.getState().attach(MAIRIE);
    useCartStore.getState().setQty(line.key, 3);
    await vi.waitFor(() => expect(useCustomerStore.getState().pendingLines).toBe(0));
    const l = useCartStore.getState().lines[0];
    expect(l?.unit_price_ttc_cents).toBe(100);
    expect(l?.price_overridden).toBe(true);
    // Pas de nouvelle résolution pour une ligne à prix forcé.
    expect(edge.resolvePrices).toHaveBeenCalledTimes(1);
  });

  it('client changé pendant l’appel : l’échec du premier est ignoré', async () => {
    useCartStore.getState().addProduct(BIC);
    let failFirst: (e: Error) => void = () => undefined;
    let releaseSecond: (v: ResolvedPrice[]) => void = () => undefined;
    vi.mocked(edge.resolvePrices)
      .mockImplementationOnce(() => new Promise((_, r) => (failFirst = r)))
      .mockImplementationOnce(() => new Promise((r) => (releaseSecond = r)));
    const first = useCustomerStore.getState().attach(MAIRIE);
    const second = useCustomerStore.getState().attach({ ...MAIRIE, id: 'autre' });
    failFirst(new Error('NETWORK'));
    await first;
    // Le tarif du second client n'est pas encore connu : l'encaissement reste bloqué.
    expect(useCustomerStore.getState().resolving).toBe(true);
    expect(useCustomerStore.getState().error).toBeNull();
    releaseSecond([resolved(BIC.id, 90, 'rule-b')]);
    await second;
    expect(useCartStore.getState().lines[0]?.unit_price_ttc_cents).toBe(90);
  });

  it('échec tarifaire du nouveau client : les tarifs du précédent sont retirés', async () => {
    useCartStore.getState().addProduct(BIC);
    vi.mocked(edge.resolvePrices)
      .mockResolvedValueOnce([resolved(BIC.id, 108, 'rule-mairie')])
      .mockRejectedValueOnce(new Error('NETWORK'));
    await useCustomerStore.getState().attach(MAIRIE);
    await useCustomerStore.getState().attach({ ...MAIRIE, id: 'autre' });
    expect(useCartStore.getState().lines[0]?.unit_price_ttc_cents).toBe(120);
    expect(useCartStore.getState().lines[0]?.pricing_rule_id).toBeNull();
    expect(useCustomerStore.getState().pricing).toEqual({});
  });

  it('attach ne remplace pas le tarif d’une quantité modifiée entre-temps', async () => {
    const line = useCartStore.getState().addProduct(BIC);
    let releaseAttach: (v: ResolvedPrice[]) => void = () => undefined;
    vi.mocked(edge.resolvePrices)
      .mockImplementationOnce(() => new Promise((r) => (releaseAttach = r)))
      .mockResolvedValueOnce([resolved(BIC.id, 96, 'rule-qty-10', 10)]);
    const pending = useCustomerStore.getState().attach(MAIRIE);
    useCartStore.getState().setQty(line.key, 10);
    await vi.waitFor(() => expect(useCartStore.getState().lines[0]?.unit_price_ttc_cents).toBe(96));
    releaseAttach([resolved(BIC.id, 108, 'rule-qty-1', 1)]);
    await pending;
    expect(useCartStore.getState().lines[0]?.unit_price_ttc_cents).toBe(96);
  });

  it('même produit sur deux lignes : chaque quantité garde son palier', async () => {
    const a = useCartStore.getState().addProduct(BIC);
    useCartStore.setState({
      lines: [a, { ...a, key: 'autre-ligne', line_no: 2, qty: 10, discount_percent: 5 }],
    });
    vi.mocked(edge.resolvePrices).mockResolvedValueOnce([
      resolved(BIC.id, 108, 'rule-qty-1', 1),
      resolved(BIC.id, 96, 'rule-qty-10', 10),
    ]);
    await useCustomerStore.getState().attach(MAIRIE);
    expect(useCartStore.getState().lines.map((l) => l.unit_price_ttc_cents)).toEqual([108, 96]);
  });

  it('échec d’une résolution de ligne après détachement : pas d’erreur affichée', async () => {
    await useCustomerStore.getState().attach(MAIRIE);
    let fail: (e: Error) => void = () => undefined;
    vi.mocked(edge.resolvePrices).mockImplementationOnce(() => new Promise((_, r) => (fail = r)));
    useCartStore.getState().addProduct(BIC);
    useCustomerStore.getState().detach();
    fail(new Error('NETWORK'));
    await vi.waitFor(() => expect(useCustomerStore.getState().pendingLines).toBe(0));
    expect(useCustomerStore.getState().error).toBeNull();
  });
});

describe('customerStore — panier restauré', () => {
  it('adopt : une résolution encore en cours ne touche ni les prix ni le client repris', async () => {
    useCartStore.setState({ lines: [], quote_id: null });
    useCartStore.getState().addProduct(BIC);
    let answer: (r: ResolvedPrice[]) => void = () => undefined;
    vi.mocked(edge.resolvePrices).mockReset();
    vi.mocked(edge.resolvePrices).mockReturnValueOnce(new Promise((ok) => (answer = ok)));
    const pending = useCustomerStore.getState().attach(MAIRIE);
    useCustomerStore.getState().adopt(null, null);
    expect(useCustomerStore.getState().resolving).toBe(false);
    answer([resolved(BIC.id, 90, 'Remise mairie')]);
    await pending;
    expect(useCustomerStore.getState().account).toBeNull();
    expect(useCustomerStore.getState().pricing).toEqual({});
    expect(useCartStore.getState().lines[0]?.unit_price_ttc_cents).toBe(120);
  });
});

describe('customerStore — personne de passage', () => {
  const DUPONT = {
    id: 'b1000000-0000-4000-8000-000000000001',
    full_name: 'Mme Dupont',
    phone: '06 12 34 56 78',
    passage_account_id: 'c0000000-0000-4000-8000-0000000000aa',
  };

  beforeEach(() => {
    useCartStore.setState({ lines: [], quote_id: null });
    useCustomerStore.setState({
      account: null,
      passageContact: null,
      pricing: {},
      quotes: [],
      resolving: false,
      pendingLines: 0,
      error: null,
    });
    useCartStore.getState().setLocked(false);
    vi.mocked(edge.resolvePrices).mockReset();
    vi.mocked(edge.resolvePrices).mockResolvedValue([]);
  });

  it('attache la fiche « Client passage » et garde le contact à côté', async () => {
    await useCustomerStore.getState().attachPassage(DUPONT);
    const s = useCustomerStore.getState();
    expect(s.account?.id).toBe(DUPONT.passage_account_id);
    expect(s.account?.display_name).toBe('Passage — Mme Dupont');
    expect(s.account?.pricing_rules_count).toBe(0);
    expect(s.passageContact).toEqual({
      id: DUPONT.id,
      full_name: 'Mme Dupont',
      phone: '06 12 34 56 78',
    });
  });

  it('un client pro attaché ensuite remplace la personne de passage', async () => {
    await useCustomerStore.getState().attachPassage(DUPONT);
    await useCustomerStore.getState().attach(MAIRIE);
    expect(useCustomerStore.getState().account?.id).toBe(MAIRIE.id);
    expect(useCustomerStore.getState().passageContact).toBeNull();
  });

  it('detach efface aussi la personne de passage', async () => {
    await useCustomerStore.getState().attachPassage(DUPONT);
    useCustomerStore.getState().detach();
    expect(useCustomerStore.getState().account).toBeNull();
    expect(useCustomerStore.getState().passageContact).toBeNull();
  });
});
