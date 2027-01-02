# SPEC partagée — Ma Papeterie POS (NF525)

Ce document fait foi pour tous les workspaces (`packages/core`, `apps/pos`, `services/tpe-bridge`, `supabase/`).
Toute divergence entre code et SPEC est un bug. Voir aussi le plan d'architecture (`docs/ARCHITECTURE.md`).

## 1. Conventions

- Montants : **entiers en centimes** (`number` côté TS, `bigint` côté SQL). Jamais de flottant pour un montant.
- Taux de TVA : chaîne canonique à 2 décimales (`"20.00"`, `"5.50"`, `"10.00"`, `"2.10"`, `"0.00"`) dans les payloads et le hash ; `numeric(5,2)` en SQL. En TS, `vatRate: number` (20, 5.5) est accepté en entrée et normalisé par `normalizeVatRate()` → `"20.00"`.
- Quantités : `number` (jusqu'à 3 décimales) ; SQL `numeric(10,3)`. Négatives sur un `refund`.
- Dates : ISO 8601 UTC avec millisecondes (`2026-09-23T14:05:07.123Z`). `business_at` = heure de la vente (poste), `received_at` = heure serveur.
- Identifiants : UUID v4 générés côté client pour `client_txn_id` (idempotence).
- Fuseau métier : `Europe/Paris` (`business_date`).

## 2. Calcul panier (`@pos/core` `cart.ts`) — porté à l'identique en plpgsql (`pos_finalize_sale`)

Entrée `CartLineInput` : `{ line_no, product_id?, ean?, sku?, label, qty, unit_price_ttc_cents, vat_rate, discount_percent (0..100, 2 déc.), eco_tax_cents (inclus dans le TTC, informatif), pricing_rule_id?, price_tier_title?, public_price_ttc_cents? }`.

Par ligne (arrondi = `Math.round` half-up sur valeur positive ; pour négatif, arrondir la valeur absolue puis réappliquer le signe → `roundHalfAwayFromZero`) :

1. `unit_after_discount_cents = round(unit_price_ttc_cents × (100 − discount_percent) / 100)`
2. `line_ttc_cents = round(unit_after_discount_cents × qty)`
3. `line_ht_cents = round(line_ttc_cents × 10000 / (10000 + rate_bp))` où `rate_bp = round(vat_rate × 100)` (20.00 → 2000)
4. `line_vat_cents = line_ttc_cents − line_ht_cents`
5. `unit_price_ht_cents = round(unit_price_ttc_cents × 10000 / (10000 + rate_bp))` (informatif)

Totaux : `vat_breakdown` = groupes par `vat_rate` triés par taux croissant (ordre lexical des chaînes canoniques équivaut à l'ordre numérique pour nos taux, mais **trier numériquement**), chaque groupe `{ rate: "20.00", base_ht_cents, vat_cents, ttc_cents }` = sommes des lignes. `total_ttc_cents = Σ line_ttc`, `total_vat_cents = Σ line_vat`, `total_ht_cents = total_ttc − total_vat`.

Paiements : `Σ payments.amount_cents − change_cents = total_ttc_cents` sinon erreur `PAYMENTS_MISMATCH`. `change_cents` ≥ 0 uniquement s'il existe un paiement `cash`. `tendered_cents = Σ amount_cents`.

## 3. Hash canonique v1 (`@pos/core` `hashChain.ts` ≡ SQL `pos_canonical_txn`)

Chaîne UTF-8, champs séparés par `|`, aucun espace, `null` → chaîne vide :

```
v1|<ticket_number>|<register_code>|<client_txn_id>|<business_at ISO ms UTC>|<kind>|<total_ht_cents>|<total_vat_cents>|<total_ttc_cents>|<vat_breakdown_canon>|<customer_account_id ou vide>|<lines_digest>|<payments_digest>|<prev_hash ou vide>
```

- `vat_breakdown_canon` = groupes triés par taux, chacun `rate:base_ht:vat:ttc`, joints par `;` (ex. `5.50:1000:55:1055;20.00:2500:500:3000`).
- `lines_digest` = SHA-256 hex de la concaténation, séparée par `\n`, des lignes triées par `line_no` : `line_no|product_id ou vide|ean ou vide|label|qty (format canonique : nombre sans zéros inutiles, ex. 1, 2.5, -1)|unit_price_ttc_cents|vat_rate|discount_percent (2 déc. ex. 0.00, 10.00)|line_ttc_cents`.
- `payments_digest` = SHA-256 hex des paiements triés par (`method`, `amount_cents`, `reference ou vide`) : `method|amount_cents|reference ou vide`, séparés par `\n`.
- `hash = SHA-256 hex (minuscules) de la chaîne`. Premier ticket d'une caisse : `prev_hash = ''`.
- Vecteurs de test : `packages/core/src/__fixtures__/hash-vectors.json` (générés par le TS, vérifiés par SQL dans `scripts/sql-tests/03_hash_vectors.sql`).

Événements (`pos_events`) : `hash = SHA-256("v1|" + id + "|" + register_id + "|" + event_type + "|" + payload::text canonique (jsonb::text Postgres) + "|" + created_at ISO + "|" + prev_hash)` — calculé **uniquement côté SQL** (pas de miroir TS requis).

## 4. `CheckoutPayload` (PWA → `pos-checkout` → `pos_finalize_sale`) — zod dans `@pos/core` `types.ts`

```ts
{
  client_txn_id: uuid,
  register_id: uuid,
  session_id: uuid,
  kind: 'sale' | 'refund',
  refund_of_transaction_id?: uuid,      // requis si refund
  refund_reason?: string,               // requis si refund
  business_at: string (ISO),
  offline_queued: boolean,
  provisional_ref?: string,
  deferred_capture?: boolean,      // CB déjà captée, enregistrement différé (§11.2)
  customer_account_id?: uuid,
  quote_id?: uuid,
  invoice_requested: boolean,
  lines: CartLineInput[] (≥1),
  payments: { method: 'cb'|'cash'|'cheque'|'gift_ucia'|'transfer', amount_cents: int, reference?: string, tpe_response?: unknown, manual_fallback?: boolean }[] (≥1),
  change_cents: int ≥ 0,
  totals: { total_ht_cents, total_vat_cents, total_ttc_cents }  // contrôle ; écart serveur → 422 TOTALS_MISMATCH
  app_version: string
}
```

Règles : `gift_ucia` et `cheque` exigent `reference` non vide ; `transfer` exige `reference` ; `cb` avec `manual_fallback=true` exige `tpe_response.reason`.

## 5. Réponse `pos-checkout` = `CheckoutResult`

```ts
{ transaction: PosTransaction, lines: PosTransactionLine[], payments: PosPayment[], ticket: TicketPayload, idempotent_replay: boolean }
```

Codes d'erreur (HTTP 4xx, corps `{ error: { code, message, details? } }`) : `UNAUTHORIZED`, `FORBIDDEN_ROLE`, `VALIDATION` (zod), `SESSION_NOT_OPEN`, `TOTALS_MISMATCH`, `PAYMENTS_MISMATCH`, `REFUND_EXCEEDS_SOLD`, `REFUND_TARGET_NOT_FOUND`, `QUOTE_NOT_FOUND`, `REGISTER_NOT_FOUND` (404), `BUSINESS_AT_OUT_OF_RANGE` (422), `CHAIN_INCONSISTENT` (409) — voir §11. 5xx : `DB_ERROR`, `FISKALY_ERROR` (n'annule PAS la vente : le résultat est renvoyé avec `signature_status='pending_signature'`).

## 6. `TicketPayload` (`@pos/core` `ticket.ts`) — rendu ESC/POS par le bridge, aperçu HTML par la PWA

```ts
{
  version: 1,
  register_code: string, ticket_number: number | null, ticket_code: string, // 'T-2026-000123' ou provisional_ref
  duplicate: boolean, kind: 'sale'|'refund', refund_of_ticket_code?: string,
  business_at: string, cashier_name: string,
  header: { company_name, address_lines: string[], siret, vat_number, phone?: string },
  customer?: { display_name, company_name?, siret?, vat_number? },
  lines: { label, qty, unit_price_ttc_cents, discount_percent, line_ttc_cents, vat_rate, price_tier_title?, public_price_ttc_cents? }[],
  vat_breakdown: { rate, base_ht_cents, vat_cents, ttc_cents }[],
  total_ht_cents, total_vat_cents, total_ttc_cents,
  payments: { method, label, amount_cents, reference? }[], change_cents,
  footer: { lines: string[] },
  compliance: { hash_short: string (8 premiers hex), signature_status, fiskaly_signature_short?: string, software: 'Ma Papeterie POS', version: string, provisional?: boolean },
  quote_number?: string, invoice_requested: boolean
}
```

Libellés paiements : cb → « Carte bancaire », cash → « Espèces », cheque → « Chèque », gift_ucia → « Bon cadeau UCIA », transfer → « Virement ».

## 7. Codec Caisse-AP (`@pos/core` `caisseAp.ts`)

- `encodeFields(fields: Array<[tag: string, value: string]>): string` → concat `tag(2) + len(3, zéro-paddée) + value` ; erreur si tag ≠ 2 car., value > 999 car. ou non ASCII.
- `decodeFields(frame: string): CaisseApFields` (`Map<string,string>` + ordre) ; tolérant : s'arrête proprement si trame tronquée (`truncated: true`).
- `buildPaymentRequest({ posNumber = '01', amountCents, action: 'debit'|'credit'|'cancel', currency = '978', protocolVersion = '0300', protocolId = '012' })` → champs dans l'ordre `CZ, CJ, CA, CB, CD, CE` avec `CB = String(amountCents)` sans padding (le préfixe de longueur suffit), `CD` = `'0'` débit, `'1'` crédit, `'2'` annulation (constantes exportées `CAISSE_AP_ACTIONS`, à ajuster depuis la spec AP sans toucher au reste).
- `parsePaymentResponse(fields)` → `{ status: 'approved'|'declined'|'pending'|'unknown', ae, af, raw }` : `AE='10'` approved, `'01'` declined, `'11'` pending, autre → unknown.
- Codes `AF` connus (exportés) : `09` format, `10` sélection, `11` abandon, `12` action inconnue, `13` devise.

## 8. API du pont TPE (`services/tpe-bridge`)

Port 8787, JSON, header `X-Bridge-Token` obligatoire (sauf `/health`), CORS strict (`allowedOrigins`) + `Access-Control-Allow-Private-Network: true`.

- `GET /health` → `{ ok, version, tpe: { host, port, reachable, timeout_ms }, printer: { type, reachable }, simulate: boolean }` (`timeout_ms`, pont ≥ 0.2.2 : durée maximale d'un paiement ; la PWA attend cette durée + 15 s, ou 660 s + 15 s avec un pont plus ancien).
- `POST /payment` `{ txn_id, amount_cents, kind: 'debit'|'credit' }` → `{ status: 'approved'|'declined'|'timeout'|'error'|'busy', code?: string, tpe_raw?: Record<string,string>, request_frame?: string, response_frame?: string, duration_ms }` (HTTP 200 même en refus ; 409 si un paiement est en cours → `status:'busy'`).
- `GET /payment/:txn_id` (pont ≥ 0.2.2) → `{ state: 'pending' }`, `{ state: 'done', result }` ou 404 `TXN_UNKNOWN`. Les 50 derniers résultats restent en mémoire, perdus au redémarrage. Réponse de `/payment` perdue : la PWA relit ici l'issue de la même transaction, sans relancer de débit.
- `POST /payment/cancel` `{ txn_id }` → `{ ok }` ou 409.
- Issue inconnue (délai dépassé, coupure sans résultat retrouvé) : la PWA bloque « Réessayer » et « Fermer » tant que le caissier n'a pas coché la vérification sur le TPE.
- `POST /print` `TicketPayload` → `{ ok }` ; `POST /print/raw` `{ base64 }` → `{ ok }` ; `POST /drawer/open` `{ reason }` → `{ ok }`.
- `WS /events` : messages `{ type: 'payment', txn_id, phase: 'connecting'|'sent'|'waiting'|'done', result? }`.
  Config `bridge.config.json` (zod) : `{ http: { port, host }, token, allowedOrigins[], tpe: { host, port: 8888, posNumber: '01', timeoutMs: 90000, currency: '978', simulate: false }, printer: { type: 'network'|'none', host?, port: 9100, codepage: 'CP858', width: 42 }, drawer: { pin: 0 } }`.

## 9. Deux projets Supabase et auth des Edge Functions

- **Projet `Pos`** (base fiscale) : auth vendeur, `pos_user_roles`, tables `pos_*`, RPC de session/vente/clôture, Edge Functions `pos-*`. La PWA s'y connecte avec `VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY`.
- **Projet `ma-papeterie`** (données métier) : la PWA lit le catalogue directement (clé anon `VITE_CATALOG_SUPABASE_URL` / `VITE_CATALOG_SUPABASE_ANON_KEY`, RPC `pos_search_products`, `pos_product_by_ean`, SECURITY INVOKER). Les données protégées passent par les Edge Functions de Pos qui appellent les RPC ma-papeterie (`pos_customer_lookup`, `pos_customer_open_quotes`, `pos_resolve_cart_prices`, `pos_apply_stock_movements`) avec le secret `MAPAP_SERVICE_ROLE_KEY` (+ `MAPAP_SUPABASE_URL`).
- **Stock** : `pos_finalize_sale` écrit une file `pos_stock_sync` (une ligne par ligne de vente, `idempotency_key = transaction_id:line_no`). `pos-checkout` tente l'application immédiate via `pos_apply_stock_movements` ; le cron `pos-stock-sync` (1 min) rejoue les lignes `pending`. Le stock n'est pas une donnée fiscale : un retard est toléré, jamais une double application.
- **Auth** : header `Authorization: Bearer <JWT utilisateur Pos>` ; la fonction appelle `auth.getUser(jwt)` puis `rpc('is_pos')` (`pos_user_roles`). Les crons appellent avec le service role de Pos (comparaison stricte).
- Secrets Pos (Edge) : `FISKALY_MODE` (`mock` | `live`), `FISKALY_BASE_URL` (obligatoire en `live`, aucune valeur par défaut ; LIVE exigée pour une caisse `live`, refusée pour une caisse `test` — §14.1), `FISKALY_API_KEY`, `FISKALY_API_SECRET`, `FISKALY_LOCATION_ID` (§14.1), `MAPAP_SUPABASE_URL`, `MAPAP_SERVICE_ROLE_KEY` (+ `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_ANON_KEY` fournis par la plateforme).
- Edge Function supplémentaire `pos-resolve-prices` : `{account_id, lines:[{product_id, qty}]}` → `{prices:[...]}` (proxy de `pos_resolve_cart_prices`).

## 10. Design (PWA)

Palette Data Noir : `bg #0a0a0f`, `surface #111118`, `border #1e1e2e`, `text #e2e8f0`, `muted #64748b`, `accent #6366f1`, `success #22c55e`, `warning #f59e0b`, `danger #ef4444`. Police Poppins (fallback system-ui). Cibles tactiles ≥ 56 px, boutons de paiement ≥ 72 px, total TTC ≥ 40 px. Format prix `fr-FR` EUR (`1 234,56 €`).

## 11. Lots 4 à 6 — hors ligne, clôtures Europe/Paris, archives, inventaire

### 11.1 Codes d'erreur ajoutés (`_shared/http.ts` ≡ `CHECKOUT_ERROR_CODES`)

| Code                       | HTTP | Origine                                                                           |
| -------------------------- | ---- | --------------------------------------------------------------------------------- |
| `BUSINESS_AT_OUT_OF_RANGE` | 422  | `business_at` hors `pos_settings.clock_tolerance` (§11.2)                         |
| `CHAIN_INCONSISTENT`       | 409  | ticket précédent introuvable au chaînage ; ZIP d'archive existant et différent    |
| `REGISTER_NOT_FOUND`       | 404  | caisse inconnue                                                                   |
| `SESSION_STALE`            | 409  | session ouverte avant le jour courant (Europe/Paris) : Z1 de la veille (0.4.0)    |
| `PERIOD_NOT_ENDED`         | 409  | archive demandée pour une période non terminée (ignorée par `pos-export-archive`) |

### 11.2 Hors ligne (lot 4) — détail : `docs/HORS-LIGNE.md`

- `pos_settings.clock_tolerance = {"online_minutes":10,"offline_hours":72,"future_minutes":5}`.
- `pos_finalize_sale`, **après** l'idempotence (un `client_txn_id` connu renvoie toujours
  `idempotent_replay: true`) : `offline_queued` + `refund` → `VALIDATION` ; en ligne
  `|business_at − now()| > online_minutes` → `BUSINESS_AT_OUT_OF_RANGE` ; hors ligne
  `business_at < now() − offline_hours` ou `> now() + future_minutes` → `BUSINESS_AT_OUT_OF_RANGE`.
- Vente hors ligne dont la session est fermée : rattachée à la session **ouverte** de la caisse
  (JET `offline_reattached`) ; aucune session ouverte → `SESSION_NOT_OPEN` (la PWA garde la vente).
- `pos_client_settings()` → `{offline_max_txns, offline_max_hours, clock_tolerance, server_now}`.
- Référence provisoire `OFF-<code caisse>-<YYYYMMDD>-<nnn>` ; JET `offline_enter`, `offline_exit`,
  `offline_replay_failed`, `offline_sale_abandoned` (abandon admin : payload complet + motif,
  enregistré avant le statut local `abandoned`), `deposit_abandoned` (même règle, acompte : §16).
- `CheckoutPayload.deferred_capture?: boolean` (défaut `false`) : paiement CB déjà capté,
  enregistrement retardé par une coupure. Exige un paiement `cb` non `manual_fallback`
  (`VALIDATION` sinon) ; applique la fenêtre hors ligne et le rattachement de session ; autorisé
  pour un remboursement ; tracé dans l'événement JET de la transaction. Aucun impact sur le hash.

### 11.3 Clôtures (lot 5)

- `pos_period_bounds(p_type, p_ref) → (period_start, period_end)` : période `daily|monthly|annual`
  contenant `p_ref`, bornes en Europe/Paris, fin exclusive. Période précédente : appeler avec
  `period_start − 1 ms` de la période courante.
- `pos-closing` : sans `period_start` (cron) → période précédente ; avec `period_start` → période
  qui le contient. Plus aucun calcul de fuseau en TypeScript (`_shared/periods.ts`).
- `pos_verify_closings_chain(register) → (ok, checked, first_break_number, reason)` (v1 et v2 depuis 0.4.0, §14.6).

### 11.4 Archives (lot 5) — `pos-archive/v1`

- **Partition contiguë** par caisse : tickets `ticket_number >` dernier archivé et
  `received_at < period_end` ; JET `id >` dernier archivé et `created_at < period_end` ; clôtures
  `closing_number >` dernière archivée et `created_at < period_end`. Première archive : depuis l'origine.
- `pos_archive_data(register, start, end)` (admin / service) →
  `{register:{id,code,label}, period_start, period_end, transactions:[row + lines + payments],
events, closings, chain_heads:{anchor_ticket_number, anchor_ticket_hash, last_ticket_number,
last_ticket_hash, last_event_id, last_event_hash, last_closing_number, last_closing_hash},
previous_archive:{id, period_start, hash, manifest_sha256, last_ticket_number, last_event_id,
last_closing_number}|null, software:{name, version}}` (`last_*` = `null` si aucun élément).
- ZIP (fflate, date d'entrée fixe) : `transactions.jsonl`, `events.jsonl`, `closings.jsonl` (une
  ligne JSON **canonique** par enregistrement — clés triées récursivement, sans espaces —, `\n`
  final, fichier vide si aucun) et `manifest.json` =
  `{format:"pos-archive/v1", register_code, period_start, period_end, generated_at, software,
files:[{name, sha256, bytes, records}], chain_heads, previous_archive:{hash, manifest_sha256}|null,
first_ticket_number, last_ticket_number}` sérialisé canoniquement (sans `\n` final).
  Horodatages du manifeste en ISO UTC ms.
- `manifest_sha256` = SHA-256 hex de `manifest.json`.
- `pos_register_archive(register, start, end, storage_path, manifest, manifest_sha256)` (service
  role) → `{archive, already_exists}` ; lit `manifest.chain_heads.last_*` ;
  `hash = SHA-256('v1|archive|' || code || '|' || start || '|' || end || '|' || manifest_sha256 || '|' || prev_hash)` ;
  JET `archive`. `pos_verify_archives_chain(register) → (ok, checked, first_break_id, reason)`.
- Stockage : bucket privé `pos-archives`, chemin `<register_code>/<YYYY-MM>.zip` (mois de Paris de
  `period_start`), jamais écrasé ; lecture admin (`is_pos_admin`).
- Implémentation : `@pos/core` `archive.ts` (`canonicalJson`, `toJsonl`, `buildArchiveFiles`,
  `verifyArchive`) ; miroir Deno `supabase/functions/_shared/archive.ts`, égalité vérifiée par
  Vitest sur `packages/core/src/__fixtures__/archive-vector.json`.
- `verifyArchive(files)` : manifeste canonique, SHA-256 / taille / nombre d'enregistrements par
  fichier, `first/last_ticket_number`, premier ticket = `anchor_ticket_number + 1` avec
  `prev_hash = anchor_ticket_hash`, chaîne des tickets recalculée (`verifyChainAsync`, mêmes règles
  que `verifyChain`), liaison `prev_hash` du JET et des clôtures, têtes `last_*`, dates de
  réception < `period_end`.

### 11.5 Edge Functions ajoutées

- `pos-export-archive` — POST, service role ou admin (`requirePosAdmin`). Entrée
  `{register_id?: uuid, period_start?: ISO, source?}` (défaut : mois précédent Europe/Paris, toutes
  les caisses actives ; cron `0 4 1 * *` UTC `{"source":"pg_cron"}`). Sortie
  `{period_start, period_end, archives:[{register_code, period_start, period_end, storage_path,
manifest_sha256, hash, already_exists, counts:{transactions, events, closings}}],
skipped:[{register_code, reason}]}`.
- `pos-stock-adjust` — POST, admin ou service role. Entrée `{items:[{product_id: uuid, counted:
int ≥ 0, idempotency_key: string(8..80), label?}] (1..200, clés uniques), reason: string(3..200),
register_id?: uuid}`. Appelle par paquets de 10 la RPC ma-papeterie
  `pos_set_stock_boutique(p_product_id, p_counted, p_reason, p_idempotency_key)` →
  `{product_id, applied, already_applied, stock_before, stock_after, delta}` (erreurs par article
  `PRODUCT_NOT_FOUND`, `VALIDATION`). Sortie `{results:[{…, error?}], event_id}` ; un événement JET
  `stock_adjustment` par lot (`items`, `applied`, `already_applied`, `errors`, `delta_sum`, `reason`).

### 11.6 Pont TPE

Option `tls: {certPath, keyPath}` (PEM) → HTTPS natif Fastify (`docs/TPE-CAISSE-AP.md` §9) ; les
clés de premier niveau de `bridge.config.json` commençant par `//` sont ignorées (commentaires).

## 12. Interface de vente (PWA) — robustesse d'encaissement et saisie

### 12.1 Argent encaissé ⇒ vente garantie

- **Brouillon d'encaissement** (`pos.checkout-draft.v1`, localStorage, écriture synchrone) : dès le
  premier paiement saisi, il contient les lignes figées, le client, les paiements (dont `captured`),
  le rendu et le `client_txn_id`. Il est effacé au succès (enregistré ou mis en file) ou à la
  fermeture sans CB captée. Après un rechargement, la page de vente affiche « Encaissement
  interrompu » avec deux choix : **Reprendre**, qui garde le même `client_txn_id` (rejeu
  idempotent), ou **Abandonner**, qui passe par une confirmation.
- **CB captée** : la feuille de paiement ne se ferme plus (Échap, « Retour au panier »). Deux
  exceptions, brouillon conservé : un refus serveur, ou une vente dont le total n'est pas encore
  réglé (§12.10). L'abandon d'un brouillon
  avec CB captée exige l'enregistrement **préalable** au JET (`logEventNow`) de
  `checkout_draft_abandoned` avec le payload complet et `captured_cents`. Le remboursement se fait
  ensuite via le TPE.
- **Panier figé** pendant l'encaissement (`cartStore.locked`) : les tarifs pro asynchrones sont
  ignorés. « Encaisser » attend la fin des résolutions en cours (`customerStore.pendingLines`).
  Une réponse tarifaire plus ancienne que la dernière requête de la même ligne est ignorée.
- Panier (`pos.cart.v1`) et client attaché (`pos.customer.v1`) persistants.
- Garde synchrone anti double validation : un seul `pos-checkout` par tap.

### 12.2 Vente à 0 €

`payments ≥ 1` reste exigé (§4, `pos-checkout`). Pour un total de 0 € sans paiement saisi, la PWA
envoie `payments: [{ method: 'cash', amount_cents: 0 }]`. Il n'y a aucun changement SQL ni de
hash.

### 12.3 Événements JET ajoutés (`pos_log_event`, type libre)

| Événement                                       | Déclencheur                          | Payload                                                                          |
| ----------------------------------------------- | ------------------------------------ | -------------------------------------------------------------------------------- |
| `line_discount`                                 | remise % modifiée                    | `product_id, label, qty, unit_price_ttc_cents, from_percent, to_percent`         |
| `price_override`                                | prix unitaire forcé (hors devis)     | `product_id, label, qty, from_cents, to_cents, public_price_ttc_cents`           |
| `qty_decreased`                                 | baisse de quantité (> 0)             | `product_id, label, from_qty, to_qty, unit_price_ttc_cents`                      |
| `sale_parked` / `sale_recalled`                 | mise en attente / rappel             | `parked_id, lines, total_ttc_cents, …`                                           |
| `sale_abandoned` (`reason: 'parked_discarded'`) | suppression d'un ticket en attente   | `lines, total_ttc_cents, quote_id`                                               |
| `checkout_draft_abandoned`                      | abandon d'un encaissement interrompu | brouillon complet + `captured_cents`                                             |
| `global_discount`                               | remise globale modifiée              | `from_percent, to_percent, lines, total_ttc_before_cents, total_ttc_after_cents` |

### 12.4 Règles de saisie

- Remise ligne plafonnée à `maxDiscountPercent` (réglage local, 30 % par défaut, modifiable par un
  administrateur uniquement). Le plafond s'applique aussi à la remise implicite d'un prix forcé,
  calculée par rapport au prix public. Au-delà, l'opération est réservée à un compte
  `is_pos_admin()`. Un prix forcé (`price_overridden`) n'est jamais remplacé par un tarif pro.
- Quantité : nombre > 0, 3 décimales maximum. Saisie directe au pavé (tap sur la quantité) ou
  multiplicateur `n*` dans la recherche (« 3* », puis scan ou tuile).
- Produits du catalogue validés (zod) : une ligne avec un prix non numérique, négatif ou `null`, ou
  une TVA hors `VAT_RATES_FR`, est écartée. Elle n'est jamais convertie en 0.
- Douchette : le 1er caractère d'une rafale est retiré du champ actif. Une rafale refusée
  (checksum) déclenche un bip et un message. La douchette est suspendue sous tout dialogue.
- Un EAN inconnu n'est pas mis en cache. Il est proposé en « article libre » avec son code.
- Tickets en attente : 10 maximum, sans valeur fiscale. Rappeler un ticket met en attente le panier
  courant.

### 12.5 Raccourcis clavier (page de vente, hors dialogue)

| Touche                      | Action                                       |
| --------------------------- | -------------------------------------------- |
| F1                          | recherche                                    |
| F2                          | article libre                                |
| F4                          | client pro                                   |
| F8                          | mise en attente                              |
| F9                          | tickets en attente                           |
| F6                          | remise globale                               |
| F12 ou Ctrl+Entrée          | encaisser                                    |
| Suppr (recherche vide)      | supprimer la dernière ligne                  |
| 1 à 5 (feuille de paiement) | CB, espèces, chèque, chèque cadeau, virement |
| 6 (feuille de paiement)     | paiement multiple                            |

Le viewport des notifications passe de F8 à Alt+N.

### 12.6 Remise globale (PWA uniquement, sans changement serveur)

Remise globale **en %** (0 à 100, 2 décimales). Chaque ligne est vendue avec
`discount_percent = max(remise de la ligne, remise globale)`, sans cumul. Ce % effectif est envoyé
tel quel dans le payload : il est haché, recalculé à l'identique par `pos_compute_cart` et imprimé
sur le ticket. Il n'y a donc aucun changement SQL, zod ou hash, et les remboursements recopient le
% stocké. La remise globale n'est jamais écrite dans les lignes du panier (la fusion des scans
n'est pas modifiée). Elle est persistée avec le panier et transportée par les tickets en attente
et le brouillon d'encaissement. Elle revient à 0 au vidage du panier et est gelée pendant
l'encaissement. Le plafond `maxDiscountPercent` s'y applique, avec une dérogation administrateur.

Une remise globale **en euros** n'est pas proposée : elle ne peut pas être exacte ligne par ligne
(arrondi unitaire, SPEC §2). La rendre exacte exigerait une ligne négative, refusée aujourd'hui
par le SQL (`unit_price_ttc_cents ≥ 0`, `qty > 0` en vente), par zod et par le contrôle des
remboursements.

### 12.7 Clôture Z : garde-fous

| Situation                                                        | Effet                                                                        |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Brouillon d'encaissement présent (CB débitée ou espèces saisies) | **Z bloqué** (`closing-draft-blocked`) : reprendre ou abandonner (§12.1)     |
| Tickets en attente                                               | avertissement (`closing-parked-warning`) ; ils restent en attente après le Z |
| Panier non vide, hors ligne, file hors ligne non vide            | Z bloqué (inchangé)                                                          |

Le brouillon enregistre la `session_id` dans laquelle l'encaissement a commencé, pour que le
message de blocage l'indique.

#### Contrôle carte et chèques (v0.7.0, PWA uniquement, sans changement serveur)

La carte bancaire et les chèques de la caisse doivent correspondre à ce que la banque encaissera.
Avant le Z, l'opérateur relève le total du ticket de télécollecte du TPE et le total des chèques
du tiroir (`settlement-check`) ; la PWA les compare à l'attendu de la session.

- Attendu par moyen (`@pos/core` `settlementCheck.ts`) : Σ règlements des tickets de la session
  (remboursements négatifs) + acomptes versés − acomptes remboursés. Lecture RLS de
  `pos_transactions` et `pos_payments` (`useSessionSettlements`), sans écriture ni trace JET.
- **Z bloqué** tant que les deux montants ne sont pas saisis, ou qu'un écart n'a pas de motif
  (3 caractères au moins). Un écart se corrige d'abord en saisissant le ticket manquant ou en
  corrigeant un moyen de paiement ou un montant encaissé (§17) ; sur une session périmée (§14.2) le ticket manquant se
  saisit dans la session suivante, avec un motif au Z. Ce qui manque est listé au-dessus du bouton
  de clôture (`closing-settlement-blocked`) ; sans carte ou sans chèque, saisir 0.
- Trace : `Contrôle règlements : Carte bancaire caisse … / TPE … (écart …) ; Chèque caisse … /
tiroir … (écart …). Motif : …`, ajoutée à `pos_sessions.notes` (`p_notes` de
  `pos_close_session`, inchangé) et affichée sur le récapitulatif de clôture (`closing-notes`).
- Règlements illisibles : le contrôle est signalé dans les notes et ne bloque pas le Z.

Espèces nettes sur les rapports (v0.7.1) : `payments_breakdown` porte les montants remis (espèces
avant rendu). Les rapports X et Z affichent les espèces nettes du rendu (`netPaymentFigures`),
le rendu d'un Z étant déduit de ses règlements (`changeFromPayments` : Σ règlements − TTC net).
La section « Règlements » retombe ainsi sur le TTC net sans ligne « Rendu monnaie » : un billet
de 50 € pour 34,64 € d'achat compte pour 34,64 €. Le récapitulatif de clôture suit la même règle.
Affichage seul : la clôture enregistrée et son empreinte sont inchangées, duplicatas compris.

### 12.8 Écran client (`/display`)

Route de premier niveau, **hors authentification** : elle ne démarre ni le runtime hors ligne ni
le verrouillage, et ne lit jamais Supabase. La caisse diffuse son état sur
`BroadcastChannel('pos-display')` (même origine, même navigateur). Messages :

- `idle` : accueil ;
- `cart` : lignes au % effectif et total ;
- `payment` : total, déjà payé, reste ;
- `sale_completed` : total, rendu, n° de ticket, affiché 8 s ; seul un nouveau panier
  l'interrompt ;
- `hello` : un écran ouvert en cours de vente reçoit le dernier état.

Données diffusées : libellés, quantités, prix, remises, totaux et au plus le `display_name` du
client pro. Jamais de SIRET, de TVA intracommunautaire ni de secret. Sans réponse de la caisse en
1 s, l'écran lit une fois le panier persisté (`pos.cart.v1`). Pour l'ouvrir : bouton
« Écran client » dans l'en-tête (`window.open`), puis placer la fenêtre sur le second écran et
appuyer sur F11.

### 12.9 KPI du jour et météo (historique, clôture)

Un encart en tête de l'historique et de l'écran de clôture montre :

- la **météo de la boutique** : type de temps, t° min/max, risque de pluie, tendance du lendemain ;
- le **CA net du jour** : ventes − remboursements ;
- le **nombre de tickets de vente** et le **panier moyen**.

La météo vient d'Open-Meteo (gratuit, sans clé), appelé depuis le navigateur. Seules les
coordonnées fixes de la boutique sont envoyées ; aucune donnée de vente ni personnelle. Le relevé
est mis en cache 1 h (`pos.weather.v1`). Hors ligne ou en cas d'échec, l'encart affiche le
dernier relevé ; sans relevé, il indique « Météo indisponible ». La météo n'est jamais bloquante.

Le classement des types de temps est identique au dashboard du site. L'analyse ventes × météo
(historique, effet à jour de semaine égal, CA attendu à 7 jours) vit sur le dashboard admin de
ma-papeterie.fr, qui dispose de l'historique.

### 12.10 Paiement multiple (v0.11.0)

Une vente se règle en plusieurs paiements, avec des moyens différents ou plusieurs fois le même
(deux cartes par exemple). Un seul ticket est enregistré, avec tous ses règlements.

- **Bouton « Paiement multiple »** (touche 6) : l'opérateur saisit le montant du prochain paiement,
  ou partage le reste en 2, 3 ou 4, puis choisit le moyen. La dernière part prend les centimes
  restants. Un montant nul, illisible ou supérieur au reste désactive les moyens.
- **Raccourcis 1 à 5** : coupés pendant cette saisie. Un chiffre tapé hors du champ lancerait sinon
  un débit sur le TPE.
- **Espèces** : un montant reçu inférieur au reste est accepté en vente, même sans ouvrir le
  paiement multiple. L'écran affiche ce qui restera à payer. Un remboursement garde le montant exact.
- **CB sans paiement multiple** : tout le reste à payer, comme avant.
- **Retrait d'un paiement** : seul son propre rendu est annulé. Une CB débitée ne se retire pas.
- **CB débitée, total non réglé** : le retour au panier est permis, le brouillon est conservé et le
  bandeau « CB déjà débitée » propose la reprise. Une fois le total réglé, la feuille ne se ferme
  plus sans enregistrer.

Le contrôle serveur ne change pas : somme des paiements − rendu = total TTC.

## 13. Rapports X / Z, mode formation, affichage, imprimante Star (v0.3.0)

### 13.1 Lecture X (`pos_x_report`)

- `pos_x_report(p_session_id) → {x_number, generated_at, register_code, session, figures}` :
  session **ouverte** uniquement (`SESSION_NOT_OPEN` sinon). Aucune écriture fiscale, aucune
  remise à zéro : ni clôture, ni compteur `closing` modifié.
- `figures` ≡ agrégats du Z1 de la même session (`pos_compute_closing` daily) : `txn_count`,
  `sales_count`, `refunds_count`, `first/last_ticket_number`, `total_ht/vat/ttc_cents`,
  `refunds_ttc_cents`, `change_cents`, `vat_breakdown`, `payments` `[{method, amount_cents, count}]`,
  `cash {opening_float_cents, expected_cash_cents}` (même formule que `pos_close_session`) et
  `grand_total_perpetual_cents` projeté (dernier GTP journalier + TTC de la session).
- Chaque lecture est tracée au JET (`x_report`) ; l'id de l'événement est le numéro de lecture.
- Test SQL : `scripts/sql-tests/pos/10_reports.sql` (X ≡ Z1, aucune clôture créée).

### 13.2 Clôtures Z1 / Z2 / Z3

| Rapport | `period_type` | Établi par                                                         |
| ------- | ------------- | ------------------------------------------------------------------ |
| Z1      | `daily`       | `pos_close_session` (fermeture de session, écran Caisse)           |
| Z2      | `monthly`     | cron quotidien 03:10 UTC ou bouton « Clôturer <mois> » (Rapports)  |
| Z3      | `annual`      | cron quotidien de janvier 03:20 UTC ou bouton « Clôturer <année> » |

`pos_close_period(p_register_id, 'monthly'|'annual', p_ref, p_created_by)` → `{closing,
already_exists}` : période contenant `p_ref` (Europe/Paris), puis `pos_compute_closing` **inchangé**
(calcul, numérotation, hash). Garde-fous préalables :

| Code                     | HTTP | Cas                                                                    |
| ------------------------ | ---- | ---------------------------------------------------------------------- |
| `PERIOD_NOT_ENDED`       | 409  | période non terminée (une clôture est définitive)                      |
| `SESSION_OPEN_IN_PERIOD` | 409  | session ouverte avant la fin de période : son Z1 manquerait au Z2 / Z3 |
| `NOTHING_TO_CLOSE`       | 409  | aucun Z1 avant la fin de période (antérieure à la mise en service)     |
| `VALIDATION`             | 400  | `daily` (le Z1 passe par la fermeture de session)                      |

`pos-closing` : `monthly` / `annual` → `pos_close_period` par caisse ; sans `register_id` (cron),
une caisse refusée est listée dans `skipped` sans bloquer les autres et le cron du lendemain la
rattrape (idempotent). Réponse `{period_type, period_start, period_end, closings: [closing +
already_exists], skipped: [{register_id, reason}]}`.

Écran **Rapports** (`/reports?tab=x|z1|z2|z3`) : lecture X (éditer, imprimer), listes des Z1 / Z2 /
Z3 de la caisse (60 derniers), aperçu et **réimpression en duplicata** (JET `reprint`,
`document: 'closing'`). Le Z1 est imprimé automatiquement une fois à la clôture.

Onglet Z1, bouton **Tous les Z en PDF** : un PDF par jour (date de Paris du début de période) pour
toutes les clôtures journalières de la caisse, au-delà des 60 affichées. Deux Z1 le même jour : un
seul fichier, chaque Z1 sur sa page. Chrome et Edge demandent un dossier et y écrivent
`Z1_<caisse>/Z1_<caisse>_<AAAA-MM-JJ>.pdf` ; relancer remplace les fichiers. Les autres navigateurs
téléchargent un ZIP du même dossier. Les rapports sont reconstruits depuis les clôtures enregistrées,
en lecture seule, avec la mention `DUPLICATA` et un événement JET `reprint` par Z1 (`format: 'pdf'`).
Une lecture en erreur arrête l'export avant le premier fichier.

Document imprimable commun `ReportPayload` (`@pos/core` `report.ts`, `buildReport`) : sections
`libellé … valeur` déjà formatées (identification, activité, chiffre d'affaires, TVA par taux,
règlements, tiroir espèces, grand total perpétuel, empreinte). Pont : `POST /print/report`
(zod `ReportPayloadSchema`). Une valeur trop longue passe à la ligne, alignée à droite : un montant
n'est jamais tronqué.

### 13.3 Mode formation

- Activation : Réglages → « Démarrer le mode formation » (panier vide et aucun encaissement
  interrompu). État `pos.training.v1` (localStorage), bandeau permanent, écran client signalé.
- Aucun appel à `pos-checkout` : `submitCheckout` renvoie `{status: 'training', ticket}` construit
  localement (`computeCart`), numéroté `FORM-0001`…, `compliance.training = true`,
  `hash_short = ''`, `signature_status = 'mock'`. Aucune file hors ligne, aucun stock.
- TPE simulé (`useTpePayment`) : jamais d'appel `/payment` au pont, donc jamais de débit réel.
- Session de caisse non requise (`session_id` fictif `00000000-0000-4000-8000-000000000000`) ;
  ouverture / clôture de session, Z2 / Z3 et inventaire sont désactivés.
- JET : rien n'est journalisé **sauf** `training_mode_start` (administrateur, en ligne, enregistré
  avant l'activation — 0.4.0), `training_sale` (chaque vente de formation, 0.4.0),
  `training_mode_end` (nombre et total des tickets de formation) et les actes réels toujours
  possibles, marqués `training: true` : `drawer_opened`, `reprint` (duplicata d'un vrai ticket ou
  d'une clôture).
- Ticket et rapport imprimés : « FORMATION — Ticket sans valeur - non enregistré », pas d'empreinte
  ni de signature. Lecture X de formation calculée sur les tickets locaux (`summarizeTickets`).
- Sortie : panier, encaissement interrompu et tickets de formation effacés ; tickets en attente
  réels (mis de côté à l'entrée) restaurés.

### 13.4 Thème clair / sombre

Réglage local `theme: 'dark' | 'light' | 'system'` (défaut `dark`). Couleurs portées par des
variables CSS `--c-*` (canaux RGB) consommées par Tailwind (`rgb(var(--c-x) / <alpha>)`) :
`:root[data-theme='dark']` = palette Data Noir (§10), `:root[data-theme='light']` = même rôles,
contrastes AA sur fond blanc. Appliqué avant le premier rendu (script en tête de `index.html`),
`system` suit `prefers-color-scheme` en direct. L'aperçu ticket / rapport reste blanc (papier).

### 13.5 Mode tactile (terminal de caisse)

Réglages `touchMode`, `virtualKeyboard` (défaut actif), `hideCursor` → `html[data-touch='on']`,
`[data-cursor='hidden']` :

- aucun zoom (double tap), aucune sélection de texte, aucun menu contextuel ni « callout »,
  retour visuel à l'appui, barres de défilement larges, curseur masqué en option ;
- bouton plein écran (kiosque) dans l'en-tête ;
- clavier du système masqué (`inputmode="none"` posé avant le focus) ;
- **clavier virtuel AZERTY** (accents, symboles, pavé numérique pour `inputMode` decimal /
  numeric) : s'ouvre à l'**appui** sur un champ (jamais sur un focus programmatique, ex. retour au
  champ de recherche après un scan), écrit par un vrai événement `input` (champs React contrôlés,
  filtres et validations inchangés), Entrée = `keydown` + soumission du formulaire. Le contenu et
  les dialogues remontent au-dessus du clavier (`--vk-h`). Les champs déjà servis par un pavé à
  l'écran portent `data-no-vk`.

### 13.6 Imprimante Star mPOP (pont 0.2.0)

`printer.commandSet: 'escpos' | 'star'`, `printer.cutter`, `printer.codepageNumber?`,
`printer.type: 'network' | 'device' | 'none'` (+ `path`), profil `printer.profile: 'star-mpop'`
= `{commandSet: 'star', width: 32, cutter: false}` (valeurs explicites prioritaires). Jeu Star :
`ESC @`, `ESC GS t 4` (CP858), `ESC GS a n`, `ESC E`/`ESC F`, `ESC i h w`, `LF`, `ESC d 3` (si
massicot), tiroir `BEL` (périphérique 1) / `SUB`. Sans massicot : 5 sauts de ligne pour la barre de
découpe. En dessous de 40 colonnes, la ventilation TVA du ticket passe sur deux lignes par taux.
`GET /health` expose `printer.command_set` et `printer.width` : l'aperçu PWA adopte la largeur de
l'imprimante. Mise en service : `docs/IMPRIMANTE-STAR-MPOP.md`.

## 14. Attestabilité NF525 (v0.4.0)

### 14.1 Signature Fiskaly sans repli silencieux (lot 1)

- `getFiskalyClient(caisse)` (`_shared/fiskaly/config.ts`, `resolveFiskalyConfig`) :

  | Caisse | Configuration                                                          | Client                          |
  | ------ | ---------------------------------------------------------------------- | ------------------------------- |
  | `live` | `FISKALY_MODE=live`, clés, `FISKALY_BASE_URL` LIVE                     | réel                            |
  | `live` | toute autre (mode mock, clés ou URL absentes, URL de test ou inconnue) | `FISKALY_NOT_CONFIGURED` levée  |
  | `test` | mode ≠ `live` ou clés absentes                                         | mock                            |
  | `test` | `FISKALY_MODE=live` + clés : URL obligatoire, URL LIVE refusée         | réel (TEST) ou `NOT_CONFIGURED` |

- `FISKALY_NOT_CONFIGURED` : la vente est enregistrée (`pending_signature`), une trace
  `signature_failed` au JET à la première tentative, aucune tentative consommée ensuite :
  `pos-sign-pending` rejoue jusqu'à configuration. `pos-closings-sync` ignore la caisse et la
  liste dans `not_configured`.
- Fiskaly injoignable (`FiskalyUnavailableError` : réseau, délai dépassé, HTTP 401, 408, 429, 502,
  503, 504) : même règle, aucune tentative consommée après la première. Une panne longue ne passe
  donc jamais un ticket en `failed`. Les autres erreurs (rejet du ticket, 403, 500, réponse sans
  signature) sont comptées : `failed` à la 50ᵉ, puis la caisse passe au ticket suivant.
- Contrat : API SIGN FR `2026-06-01` (en-tête `X-Api-Version`). Corps des requêtes validés contre la
  spécification OpenAPI officielle le 31/12/2026. **Aucun appel réel effectué**, faute de clés TEST
  (`docs/BASCULE.md`, J-5).
- Prérequis dans Fiskaly : organisation UNIT et sa clé d'API, Taxpayer puis Location `BRANCH`, tous
  deux `COMMISSIONED`. L'identifiant de la Location va dans `FISKALY_LOCATION_ID`. Sans lui, une caisse
  non mise en service lève `FISKALY_NOT_CONFIGURED`. Le System de la caisse est créé et mis en
  service à la première vente. En LIVE, un System est facturable dès sa mise en service.
- Un ticket = deux enregistrements : `INTENTION`, puis `TRANSACTION` (`RECEIPT` pour une vente,
  `CORRECTION` pour un remboursement, qui cite l'enregistrement d'origine). La signature gardée est
  celle de la `TRANSACTION`.
- Réponse perdue : chaque écriture porte une clé d'idempotence stable, tirée du ticket. Fiskaly la
  retient 24 h : un nouvel essai rend le même enregistrement. Au-delà de 23 h, le client cherche
  d'abord le ticket dans les enregistrements du System. Déjà signé avec la même empreinte, sa
  signature est reprise ; empreinte différente, erreur 409 comptée comme un rejet ; recherche
  non concluante, erreur et aucun envoi.
- Limite connue : Fiskaly prévoit un rejeu `REPLAY`, limité à 24 h, pour les ventes faites hors ligne.
  Il n'est pas pris en charge. Un ticket envoyé en retard part comme un ticket normal, avec sa vraie
  date de vente. À faire valider par Fiskaly avant `live`.
- Hypothèses à faire valider par Fiskaly : TVA à 0 % envoyée en `NOT_SUBJECT`, carte bancaire envoyée
  en `OTHER` (le pont ne fournit pas de numéro masqué).
- Clôtures : `pos-closings-sync` relève les clôtures Fiskaly et les liste dans `unmatched`, sans les
  rattacher à `pos_closings`. Fiskaly ne documente pas la période couverte par une clôture : un
  rattachement automatique pourrait être faux. `pos_closings.fiskaly_closing_id` reste donc vide.
- Tickets `failed` (v0.10.0) : Réglages, « Signatures Fiskaly » (admin), compte par caisse
  (`pos_signature_backlog`) et remise en file avec motif d'au moins 10 caractères
  (`pos_requeue_failed_signatures`, JET `signature_requeued`). Le contenu et le hash du ticket ne
  changent pas, `pos-sign-pending` le signe ensuite.
- Défense en base : `pos_mark_signature(…, 'signed', …)` sur une caisse `live` avec une signature
  simulée (`pos_signature_is_mock` : record `mock-…`, payload `mock: true` ou `mode: 'mock'`) →
  `FISKALY_MOCK_FOR_LIVE_REGISTER`, ticket inchangé.
- Tests : `scripts/fiskaly/config.test.ts`, `scripts/fiskaly/unavailable.test.ts`,
  `scripts/fiskaly/lostResponse.test.ts`, `scripts/fiskaly/format.test.ts`,
  `scripts/fiskaly/closings.test.ts` (Vitest), `scripts/sql-tests/pos/13_fiskaly_live_guard.sql`,
  `scripts/sql-tests/pos/26_requeue_signatures.sql`.

### 14.2 Clôture Z journalière garantie (lot 2)

- `pos_finalize_sale` : session (d'origine ou de rattachement) ouverte avant
  `pos_period_bounds('daily', now()).period_start` → `SESSION_STALE` (409), vente comme
  remboursement, en ligne comme rejouée. Contrôle placé après l'idempotence.
- `pos_flag_stale_sessions()` (service role) : JET `session_stale` `{session_id, session_number,
opened_at, business_date, day_start}`, au plus un par session et par jour. Cron
  `pos-session-stale` `5 1,2 * * *` UTC (= 03:05 Europe/Paris été comme hiver, second passage sans
  effet).
- PWA : `useSessionStale()` (date métier du poste réévaluée chaque minute, ou refus serveur
  `SESSION_STALE` mémorisé par session) → écran bloquant « Clôture Z de la veille obligatoire »
  (`StaleSessionBlock`) qui mène à `/closing`. Sur session périmée, la file hors ligne en attente et
  un encaissement interrompu ne bloquent pas le Z (ils rejoignent la session suivante) ; les
  éléments en échec bloquent toujours. Rejeu : `SESSION_STALE` → élément `pending`, arrêt
  `session_stale`.
- Tests : `scripts/sql-tests/pos/14_session_stale.sql`, `apps/pos/src/lib/sessionStale.test.ts`,
  `offlineQueue.test.ts` (SESSION_STALE).

### 14.3 Paramétrage fiscal tracé (lot 3)

- `authenticated` n'a plus `INSERT` / `UPDATE` sur `pos_settings` ni `pos_registers` (policies
  d'écriture supprimées) ; `DELETE` interdit par trigger sur les deux tables.
- RPC (`is_pos_admin()`, motif ≥ 10 caractères, sinon `VALIDATION`) :
  - `pos_admin_set_setting(p_key, p_value, p_reason)` — clés `legal`, `ticket_footer`,
    `offline_max_txns`, `offline_max_hours`, `clock_tolerance` (`software` : migration seulement) ;
  - `pos_admin_update_register(p_register_id, p_patch, p_reason)` — colonnes `label`, `is_active`,
    `fiskaly_env`, `fiskaly_system_id` (`code` → `REGISTER_CODE_IMMUTABLE`).
- Triggers AFTER (tous chemins : RPC, service role, migration) : JET `settings_change` `{key, op,
old, new, actor:{user_id, role, via, reason}}` sur **chaque caisse active** (le JET global n'est
  ni archivé par caisse ni ancré dans les clôtures) ; JET `register_change` `{register_id, code, op,
changed, old, new, actor}` sur la caisse. Le motif est transmis par `pos.change_reason`
  (`set_config` local à la transaction) ; `via: 'direct'` signale une écriture hors RPC.
- Garde-fous BEFORE : `REGISTER_CODE_IMMUTABLE` ; `REGISTER_LIVE_LOCKED` (live → test après une
  transaction enregistrée depuis le passage en live, `pos_register_has_live_txn`) ;
  `CLOCK_TOLERANCE_OUT_OF_RANGE` (`online_minutes` 1..10, `offline_hours` 1..72,
  `future_minutes` 0..10).
- `signing.ts` enregistre le `fiskaly_system_id` par `pos_admin_update_register` (motif
  « Commissionnement Fiskaly automatique »). La PWA n'écrivait pas ces tables (lectures seules).
- Tests : `scripts/sql-tests/pos/15_fiscal_settings.sql` (`settings_change` exercé en base locale
  seulement : `PGOPTIONS='-c pos.test_local=on'`).

### 14.4 TRUNCATE et compteurs (lot 4)

- `pos_forbid_truncate()` : trigger `BEFORE TRUNCATE FOR EACH STATEMENT` (`trg_<table>_no_truncate`,
  « NF525: … is immutable ») sur `pos_transactions`, `pos_transaction_lines`, `pos_payments`,
  `pos_events`, `pos_closings`, `pos_sessions`, `pos_archives`, `pos_counters`, `pos_stock_sync`,
  `pos_order_settlements`, `pos_document_settlements`, `pos_transaction_passage_contacts`,
  `pos_settings`, `pos_registers` (et `pos_offline_refs`, lot 5). `TRUNCATE … CASCADE` est couvert.
- `REVOKE TRUNCATE` de `service_role`, `authenticated`, `anon` sur ces tables.
- `pos_counters` : `DELETE` interdit ; `UPDATE` seulement `value = value + 1` (même caisse, même type).
- Test : `scripts/sql-tests/pos/16_truncate_counters.sql`.

### 14.5 File hors ligne vérifiable (lot 5)

- `pos_offline_refs` (immuable, `UNIQUE (register_id, business_day, seq)`, `client_txn_id`
  unique) : référence `OFF-<caisse>-<AAAAMMJJ>-<nnn>` reçue, `source` `sale` (vente rejouée,
  `pos_finalize_sale`) ou `abandoned` (JET `offline_sale_abandoned`, trigger sur `pos_events`).
- Au rejeu, numéro > maximum connu du jour + 1 → JET `offline_gap` `{detected_by: 'replay',
business_day, provisional_ref, previous_max_seq, missing}`. Référence mal formée ou d'une autre
  caisse → `offline_ref_invalid` ; numéro déjà reçu → `offline_ref_duplicate` (la vente est
  enregistrée dans tous les cas : elle a été payée).
- Fin de file : `offline_exit` porte `register_code` et `last_seq_by_day` `{"AAAAMMJJ": n}`
  (`lastProvisionalSeqByDay`, file tous statuts + compteur du jour). `pos_offline_gaps(caisse)` =
  numéros `1..max(reçu, déclaré)` absents ; `pos_offline_gaps_summary` →
  `{count, days:[{business_day, missing}], chain_breaks}`.
- Chaînage local (`@pos/core` `offlineChain.ts`) : `offline_chain_hash = SHA-256("offline-chain/v1|"
  - prev + "|" + canonicalJson(payload sans offline_chain_prev / offline_chain_hash))`,
`offline_chain_prev` = empreinte de l'élément précédent (`''`au départ, tête en`meta`
`offline_chain_head`). Champs optionnels du `CheckoutPayload`(validateur, zod`pos-checkout`),
recopiés dans le payload JET de la vente ; **jamais dans le hash v1**.
`pos_offline_chain_breaks(caisse)` : maillons dont le prédécesseur n'a jamais été reçu ni tracé.
- Z1 : `pos_compute_closing` (daily) journalise `offline_gap` `{detected_by: 'closing', count,
days}` s'il reste des trous, fige `pos_closings.offline_gaps` et ajoute
  `offline_gaps_unresolved` à l'événement `closing`. Rapport Z1 : section « Hors ligne » (trous non
  résolus, maillons manquants). Hash de clôture inchangé par ce lot.
- Tests : `scripts/sql-tests/pos/17_offline_refs.sql`, `packages/core/src/offlineChain.test.ts`,
  `report.test.ts`, `apps/pos/src/lib/offlineQueue.test.ts` (chaînage, `last_seq_by_day`).

### 14.6 Ancrage du JET et des archives dans la clôture (lot 6)

- Hash de clôture **v2** (toute clôture créée à partir de 0.4.0, `pos_closings.hash_version = 2`) :
  `SHA-256("v2|closing|numéro|type|début|fin|nb tickets|total TTC|GTP|tête JET|hash dernière
archive|prev_hash")`. Tête JET = hash du dernier événement de la caisse créé avant la fin de
  période (`jet_head_event_id`, `jet_head_hash`, après le `offline_gap` éventuel du Z1) ; dernière
  archive = archive de la caisse la plus récente créée avant la fin de période
  (`archive_head_id`, `archive_head_hash`) ; `''` si absent. Les clôtures existantes restent
  **v1** (formule inchangée, toujours vérifiable).
- `pos_closing_canonical` / `pos_closing_hash(version, …)` (SQL) ≡ `@pos/core` `closing.ts`
  (`closingCanonical`, `closingHash`, `verifyClosingsChain`), vecteurs figés
  `packages/core/src/__fixtures__/closing-vectors.json` (v1, v2, v2 sans archive).
- `pos_verify_closings_chain` : v1 et v2 ; en v2, contrôle en plus que les têtes stockées sont
  toujours le hash de l'événement / de l'archive référencés → `JET_HEAD_MISMATCH`,
  `ARCHIVE_HEAD_MISMATCH` (falsification du JET même rechaîné). `pnpm verify-chain` recalcule la
  chaîne des clôtures hors base (`@pos/core`, têtes relues) en plus du contrôle SQL.
- L'événement JET `closing` porte `hash_version`, `hash` et les deux têtes.
- Fiskaly : aucune clôture n'est envoyée par le dépôt (les clôtures Fiskaly sont produites par
  Fiskaly et seulement rapprochées par `pos-closings-sync`) ; les têtes ne peuvent donc pas partir
  dans un « payload de clôture Fiskaly » (écart documenté, voir PR 0.4.0).
- Tests : `scripts/sql-tests/pos/18_closings_v2.sql` (vecteurs, falsification du JET détectée),
  `packages/core/src/closing.test.ts`.

### 14.7 Duplicatas, mode formation, caisses d'essai (lot 7)

- `pos_reprint(p_transaction_id, p_training default false)` → `{duplicate_number, event_id,
transaction_id, ticket_number}` : JET `reprint` `{document: 'ticket', transaction_id,
ticket_number, duplicate_number, synchronous: true}` écrit **avant** l'impression ; rang =
  réimpressions déjà tracées du ticket + 1 (verrou par ticket). `TicketPayload.duplicate_number`
  (optionnel) → « DUPLICATA n°X » (aperçu PWA, pont 0.2.1). Historique : duplicata imprimé
  seulement après succès ; refusé hors ligne. Le best effort `logEvent('reprint')` de l'historique
  est supprimé (les duplicatas de clôture de l'écran Rapports restent journalisés par `logEvent`).
- Mode formation : activation réservée à un administrateur (`useIsAdmin` côté PWA ;
  `pos_log_event('training_mode_start')` → `FORBIDDEN_ROLE` sinon), en ligne, `training_mode_start`
  enregistré avant l'activation. Chaque vente de formation → JET `training_sale` `{training: true,
training_code: 'FORM-nnnn', kind, business_at, lines, total_ttc_cents, payments}` ; le serveur
  refuse un `training_sale` sans `training: true` ou portant `ticket_number`, `hash` ou
  `transaction_id`.
- `pos_registers.is_test` (défaut `false`) : `TEST-01`, `TEST-10`, `T08-*`, `TESTVEC-*` marquées
  par la migration (tracé `register_change`, `via: 'migration'`) ; modifiable par
  `pos_admin_update_register`. `pnpm verify-chain` affiche `[ESSAI]` ; les rapports X / Z portent
  « CAISSE D'ESSAI - HORS EXPLOITATION » (`ReportContext.test_register`). Les tests SQL créent leurs
  caisses avec `is_test = true`.
- Tests : `scripts/sql-tests/pos/19_reprint_training.sql`, `apps/pos/src/lib/training.test.ts`,
  `packages/core/src/ticket.test.ts`, `report.test.ts`, `services/tpe-bridge/test/renderer.test.ts`.

## 15. Mouvements d'espèces hors vente (v0.5.0)

Remise en banque (`bank_deposit`), retrait / prélèvement (`withdrawal`) : **sorties** ; apport
d'espèces (`cash_in`) : **entrée**. Ni ticket, ni chiffre d'affaires, ni TVA, ni grand total
perpétuel : seules les espèces attendues du tiroir changent.

| Élément           | Règle                                                                                                                                                                                                                                     |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Table             | `pos_cash_movements` : `kind`, `amount_cents` (> 0, ≤ 1 000 000 €), `reason` (1–200 car.), `reference` (≤ 60), `client_movement_id` unique, `event_id` (JET) ; UPDATE / DELETE / TRUNCATE interdits, lecture RLS `is_pos()`               |
| Écriture          | `pos_record_cash_movement(session, kind, amount_cents, reason, reference, client_movement_id)` : session ouverte (périmée acceptée : ce n'est pas une vente), idempotente, JET `cash_movement` ; erreurs `VALIDATION`, `SESSION_NOT_OPEN` |
| Espèces attendues | fond + Σ espèces encaissées − Σ rendu + Σ apports − Σ sorties, identique en X (`pos_x_report` → `figures.cash.movements`, `movements_in_cents`, `movements_out_cents`) et au Z1 (`pos_close_session`, totaux dans le JET `session_close`) |
| Rapports X / Z1   | « Tiroir espèces » : lignes Apports / Sorties avant « Espèces attendues » ; section « Mouvements d'espèces » (heure, type, montant signé, motif, réf., totaux). Le Z1 relit `pos_cash_movements` de la session                            |
| PWA               | écran **Caisse**, bloc « Mouvements d'espèces » : bouton « Nouveau mouvement » (type, montant, motif proposé, n° de bordereau), liste et solde de la session ; indisponible hors ligne et en mode formation                               |
| Bon imprimé       | `buildCashMovementVoucher` (`@pos/core`) : « MOUVEMENT D'ESPÈCES », document non fiscal, ligne de signature ; envoyé au pont au format `ReportPayload` (`kind` `X`, accepté par le pont 0.2.1 sans mise à jour) ; le tiroir s'ouvre       |

## 16. Acomptes sur devis (v0.6.0)

Livraison de biens : la TVA est exigible à la livraison (art. 269-2-a CGI), pas à l'acompte.
L'acompte est donc une **opération de règlement hors chiffre d'affaires** (ni ticket, ni TVA, ni
grand total perpétuel) ; le solde est une **vente normale au montant total** du devis, réglée en
partie par le moyen de paiement `deposit` (« Acompte »).

| Élément             | Règle                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tables              | `pos_deposits` : `kind` (`deposit` / `refund`), `deposit_number` (compteur `deposit`, continu par caisse), `deposit_code` `ACP-<caisse>-<nnnnnn>`, `customer_account_id` (obligatoire), `customer_snapshot`, `quote_id` / `quote_number`, `amount_cents` > 0, `method` (`cb`, `cash`, `cheque`, `transfer`), `reference`, `tpe_response`, `manual_fallback`, `client_deposit_id` unique, `event_id` ; `pos_deposit_applications` (`deposit_id`, `transaction_id`, `amount_cents`). UPDATE / DELETE / TRUNCATE interdits, lecture RLS `is_pos()` |
| Solde disponible    | versé − imputé − remboursé (`pos_deposit_available`, `pos_deposit_balances(client, devis?, ouverts seuls)`)                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Encaissement        | `pos_record_deposit` : session ouverte et non périmée (`SESSION_NOT_OPEN`, `SESSION_STALE`), idempotente par `client_deposit_id`, JET `deposit`. CB : passage au TPE **avant** l'enregistrement (réponse TPE conservée ; repli manuel `manual_fallback` + référence du ticket TPE)                                                                                                                                                                                                                                                              |
| Remboursement       | `pos_refund_deposit` : solde **non imputé** uniquement, motif obligatoire, JET `deposit_refund`                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Imputation au solde | paiement `{ method: 'deposit', reference: <code ACP>, amount_cents }` (vente uniquement, montant > 0, client rattaché) ; `pos_finalize_sale` verrouille l'acompte (`FOR UPDATE`) puis contrôle `DEPOSIT_NOT_FOUND` (404), `DEPOSIT_CUSTOMER_MISMATCH` (422), `DEPOSIT_INSUFFICIENT` (422), acomptes ≤ total (`PAYMENTS_MISMATCH`) ; insertion dans `pos_deposit_applications` dans la même transaction, clé `deposits` dans le JET de la vente. Hash `v1` inchangé (le moyen figure déjà dans le digest des paiements)                          |
| Espèces attendues   | X et Z1 : … + acomptes espèces − remboursements espèces ; un paiement `deposit` n'est pas de l'argent encaissé                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Rapports X / Z1     | `figures.deposits` (`pos_session_deposit_figures`) : versés et remboursés par moyen, imputés, entrées / sorties espèces ; section « Acomptes (hors chiffre d'affaires) », ligne tiroir « Acomptes espèces (net) », moyen `deposit` libellé « Acomptes imputés ». Z1 relu : `pos_deposits` de la session + `payments_breakdown.deposit`                                                                                                                                                                                                          |
| Edge                | `pos-deposit` (`record`, `refund`, `list`) ; `pos-checkout` accepte `deposit` ; `pos-customer-quotes` ajoute `deposits_available_cents` à chaque devis                                                                                                                                                                                                                                                                                                                                                                                          |
| PWA                 | fenêtre Devis : « Acompte… » (montant proposé 30 %, moyen, CB via le TPE, reçu ticket + facture d'acompte A4), badge acompte disponible, liste des acomptes du client avec « Rembourser… » ; feuille de paiement : acompte du devis importé imputé d'office (retirable), bandeau « Imputer » pour les autres acomptes du client                                                                                                                                                                                                                 |
| Réponse perdue      | l'opération et sa `client_deposit_id` sont sauvegardées sur le poste avant l'envoi (`pos.pending-deposit.v1`) ; fermeture ou rechargement : bandeau « à terminer », et toute ouverture de la fenêtre reprend d'abord cette opération avec la même clé (aucun doublon). Refus métier hors CB : saisie libérée. CB débitée : conservée jusqu'à l'enregistrement ou l'abandon admin motivé (JET `deposit_abandoned`, payload complet, enregistré avant l'effacement local)                                                                         |
| Hors ligne          | acompte et imputation **en ligne uniquement** (contrôle serveur) ; refusés en mode formation                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Facture A4          | lignes « Acompte versé ACP-… » en négatif puis « Net réglé ce jour » ; facture d'acompte : « Acompte non soumis à TVA — TVA exigible à la livraison »                                                                                                                                                                                                                                                                                                                                                                                           |
| Pont TPE            | schéma ticket : moyen `deposit` accepté (mise à jour du pont nécessaire pour imprimer un ticket de solde)                                                                                                                                                                                                                                                                                                                                                                                                                                       |

## 17. Détail et correction des règlements carte et chèques (v0.8.0 à v0.10.0)

Un ticket saisi avec le mauvais moyen de paiement crée un écart au contrôle de clôture (§12.7) et
l'écart inverse dans le tiroir. L'opérateur voit les opérations, puis corrige le moyen. La
correction **s'ajoute** au ticket, elle ne le modifie pas.

| Élément           | Règle                                                                                                                                                                                                                                                                                                                              |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Table             | `pos_payment_corrections` : `payment_id`, `ticket_number`, `from_method`, `to_method`, `amount_cents` (≠ 0, négatif sur un remboursement), `reason` (1–200 car.), `reference` (≤ 60), `client_correction_id` unique, `seq` (la dernière fait foi), `event_id` (JET) ; UPDATE / DELETE / TRUNCATE interdits, lecture RLS `is_pos()` |
| Écriture          | `pos_correct_payment_method(payment, to_method, reason, reference, client_correction_id)` : session ouverte (périmée acceptée : aucun ticket n'est ajouté), idempotente, JET `payment_correction` ; référence obligatoire vers chèque, bon cadeau et virement                                                                      |
| Refus             | `VALIDATION`, `SESSION_NOT_OPEN`, `PAYMENT_NOT_CORRECTABLE` (`tpe_confirmed` : carte confirmée par le TPE ; `deposit` : acompte imputé ; `zero_amount` : montant nul)                                                                                                                                                              |
| Montant           | calculé par le serveur : paiement entier ; espèces nettes du rendu, imputé du plus gros paiement espèces au plus petit (même règle dans `settlementOperations` de `@pos/core`)                                                                                                                                                     |
| Espèces attendues | X et Z1 : … + corrections vers les espèces − corrections depuis les espèces (`pos_session_correction_figures`)                                                                                                                                                                                                                     |
| Rapports X / Z1   | `figures.payment_corrections` ; section « Corrections de moyen de paiement ». `payments_breakdown` garde les moyens d'origine                                                                                                                                                                                                      |
| PWA, clôture      | par moyen : liste des opérations de la session, ouverte d'office en cas d'écart ; pistes au montant exact de l'écart (autre moyen, moyen erroné, double débit, ticket en attente) ; bouton « Corriger ». Indisponible hors ligne et en mode formation                                                                              |
| Limites           | une opération absente de la liste s'ajoute (§17.2). Un acompte se corrige depuis l'écran Acomptes. La synchronisation vers ma-papeterie (`pos-sales-sync`) envoie les moyens d'origine                                                                                                                                             |

### 17.1 Montant encaissé (v0.9.0)

Ticket juste mais montant mal tapé sur le TPE, ou chèque d'un autre montant : le montant réellement
encaissé est enregistré à côté du ticket. Le ticket garde son montant et le chiffre d'affaires ne
change pas. Si c'est le ticket qui est faux : remboursement puis nouvelle vente.

| Élément         | Règle                                                                                                                                                                                                                                                                                                                         |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Table           | `pos_payment_amount_corrections` : `payment_id`, `ticket_number`, `method` (moyen en vigueur), `from_amount_cents`, `to_amount_cents` (≠ 0, même signe), `reason` (1–200 car.), `client_correction_id` unique, `seq` (la dernière fait foi), `event_id` (JET) ; mêmes interdictions et même RLS que `pos_payment_corrections` |
| Écriture        | `pos_correct_payment_amount(payment, amount_cents, reason, client_correction_id)` : session ouverte, idempotente, JET `payment_amount_correction`                                                                                                                                                                             |
| Moyens          | carte en saisie manuelle, chèque, bon cadeau, virement                                                                                                                                                                                                                                                                        |
| Refus           | `VALIDATION`, `SESSION_NOT_OPEN`, `PAYMENT_NOT_CORRECTABLE` (`cash` : compté dans le tiroir ; `tpe_confirmed` ; `deposit` ; `zero_amount`)                                                                                                                                                                                    |
| Enchaînement    | une correction de moyen déplace le montant en vigueur (`pos_payment_current_amount`), donc le montant corrigé                                                                                                                                                                                                                 |
| Rapports X / Z1 | `figures.payment_corrections.amounts` et `amount_net_cents` ; section « Corrections de montant encaissé » avec le total « Écart avec les tickets ». Total TTC, TVA et `payments_breakdown` inchangés                                                                                                                          |
| PWA, clôture    | « Corriger » propose « Moyen de paiement » ou « Montant encaissé » ; sans piste au montant exact, l'écran invite à comparer la liste au ticket de télécollecte                                                                                                                                                                |

### 17.2 Opérations manquantes (v0.10.0)

Une ligne du TPE ou un chèque absent de la liste s'ajoute depuis le contrôle de clôture, bouton
« Ajouter une opération manquante ». L’opérateur choisit d'abord la nature.

| Cas                                          | Effet                                                                                                                                                                 |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Vente faite, ticket oublié (session du jour) | un vrai ticket est créé, règlement carte en saisie manuelle ou chèque, sans relancer le TPE : chiffre d'affaires et TVA complets                                      |
| Vente faite, ticket oublié (session périmée) | ligne `vente_sans_ticket` pour équilibrer le contrôle ; le ticket se fait dans la session suivante, avec une ligne `regularisation` négative (« Déjà comptée avant ») |
| Encaissement sans vente                      | ligne `hors_vente`, sans chiffre d'affaires ni TVA                                                                                                                    |

| Élément         | Règle                                                                                                                                                                                                                                                                                                      |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Table           | `pos_settlement_additions` : `method` (`cb`, `cheque`), `nature`, `amount_cents` (≠ 0), `reason` (1–200 car.), `reference` (≤ 60, obligatoire pour un chèque), `cancels_addition_id` unique, `client_addition_id` unique, `event_id` (JET) ; mêmes interdictions et même RLS que `pos_payment_corrections` |
| Écriture        | `pos_add_settlement_operation`, `pos_cancel_settlement_addition` (ligne inverse, motif) : session ouverte, idempotentes, JET `settlement_addition`                                                                                                                                                         |
| Refus           | `VALIDATION`, `SESSION_NOT_OPEN` ; `vente_sans_ticket` refusée tant que la session accepte les ventes                                                                                                                                                                                                      |
| Rapports X / Z1 | `figures.payment_corrections.additions` et `addition_net_cents` ; section « Carte et chèques sans ticket ». Total TTC, TVA, `payments_breakdown` et grand total inchangés                                                                                                                                  |
| Limites         | indisponible hors ligne et en mode formation                                                                                                                                                                                                                                                               |

Tests : `scripts/sql-tests/pos/23_payment_corrections.sql`,
`scripts/sql-tests/pos/24_payment_amount_corrections.sql`,
`scripts/sql-tests/pos/25_settlement_additions.sql`,
`packages/core/src/paymentCorrection.test.ts`, `apps/pos/e2e/settlement-check.spec.ts`.
