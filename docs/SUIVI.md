# Suivi du chantier

État au 02/01/2027. À mettre à jour avant chaque pause ou changement de session. Au retour, vérifier
l'état réel du dépôt, puis reprendre à la première étape non cochée.

## Objectif

Fiabiliser la caisse (ventes, acomptes, factures, données lues) et le pont TPE, puis installer le
pont 0.2.2 sur le PC comptoir et le valider sur le vrai TPE. Depuis le 28/12/2026 : voir et corriger
les opérations carte et chèques en écart à la clôture (0.8.0), montant encaissé compris (0.9.0).
Depuis le 29/12/2026 : ajouter une opération manquante et ne plus perdre de signature Fiskaly
(0.10.0), puis régler une vente en plusieurs paiements (0.11.0). Le 31/12/2026 : client Fiskaly aligné
sur la spécification officielle, points restants du suivi traités. Le 02/01/2027 : export de tous les
Z1 en PDF.

## Où on en est

| Élément                                            | État                                                                           |
| -------------------------------------------------- | ------------------------------------------------------------------------------ |
| Branche par défaut                                 | `claude/pos-nf525-papeterie-lkcvsl`, commit `6f421a8` (il n'y a pas de `main`) |
| Branche de travail                                 | `claude/keen-turing-b15cw3`                                                    |
| PR #49 (fiabilité)                                 | fusionnée, `162fe81`                                                           |
| PR #50 (déploiement TPE)                           | fusionnée, `00b764d`                                                           |
| PR #51 (suivi)                                     | fusionnée, `404531a`                                                           |
| PR #52 (points connus)                             | fusionnée, `734e0bd`                                                           |
| PR #53 (panne Fiskaly)                             | fusionnée, `59adbb0`                                                           |
| PR #54 (suivi)                                     | fusionnée, `fdccc65`                                                           |
| PR #55 (0.8.0, écarts carte et chèques)            | fusionnée, `b59e9b3`                                                           |
| PR #56 (suivi)                                     | fusionnée, `be09a2b`                                                           |
| PR #57 (0.9.0, montant encaissé)                   | fusionnée, `6c4791d`                                                           |
| PR #58 (test Échap, suivi)                         | fusionnée, `ddc4ed6`                                                           |
| PR #59 (suivi)                                     | fusionnée, `90fe507`                                                           |
| PR #60 (0.10.0, opérations manquantes, signatures) | fusionnée, `03c83a8`                                                           |
| PR #61 (suivi)                                     | fusionnée, `4c735a6`                                                           |
| PR #62 (0.11.0, paiement multiple)                 | fusionnée, `74f70c0`                                                           |
| PR #63 (suivi)                                     | fusionnée, `1b3a904`                                                           |
| PR #64 (Fiskaly, pont, tests SQL)                  | fusionnée, `e479c13`                                                           |
| PR #65 (skills Claude Code)                        | fusionnée, `08008cf`, sans effet sur la caisse                                 |
| PR #66 (suivi, test de l'historique)               | fusionnée, `279cf9b`                                                           |
| PR #67 (export PDF des Z1)                         | fusionnée, `cbb22d3`                                                           |
| PR #68 (suivi)                                     | fusionnée, `d851a57`                                                           |
| PR #69 (test du mode formation)                    | fusionnée, `6f421a8`                                                           |
| Caisse (Netlify)                                   | `6f421a8` publié en production le 02/01/2027 à 09:13 UTC (0.11.0)              |
| Edge Functions (Pos)                               | déployées sur `e479c13` le 31/12/2026 à 08:56 UTC                              |
| Base Pos                                           | à jour, `20261231100000` comprise (0.11.0)                                     |
| Pont TPE                                           | paquet 0.2.2 prêt, **installation sur le PC comptoir non confirmée**           |

## Fait

**PR #49**

- Vente : tarifs et client conservés à la mise en attente, au rappel et à la reprise.
- Acompte : opération et clé d'idempotence sauvegardées avant l'envoi, donc pas de doublon après
  une coupure.
- TPE : la caisse attend plus longtemps que le pont, puis relit le résultat (`GET /payment/:txn_id`,
  pont 0.2.2) sans relancer de débit.
- Réseau : réponse coupée traitée comme `NETWORK`, réponse bloquée comme `TIMEOUT`.
- Données : lectures complètes malgré le plafond de lignes PostgREST.
- Factures : envoi refusé si la lecture du client échoue.

**PR #50**

- Paquet du pont produit avec `--config.node-linker=hoisted`. Sans cette option, la copie casse les
  liens et le pont s'arrête avec `MODULE_NOT_FOUND`.
- `windows-install.ps1` : contrôle du paquet avant l'arrêt du pont, ancienne version gardée dans
  `precedent\`, option `-Rollback`.
- Procédure : `services/tpe-bridge/deploy/README.md`, §1 et §6.

**PR #52 (points connus du suivi)**

- Tickets du jour : `fetchDayTickets` lit par numéro croissant jusqu'à une page vide, quel que soit
  le plafond PostgREST.
- Signatures en attente : une caisse bloquée n'arrête plus les autres. `pos_pending_signatures`
  partage sa page entre les caisses, l'ordre des tickets est gardé dans chacune.
- `pos-send-receipt` et `pos-admin-invoice` : `NOT_FOUND` seulement si le ticket n'existe pas. Une
  panne donne `INTERNAL`.
- `ci.yml` et docs : vraie branche par défaut, migrations par `deploy-supabase.yml`.

**PR #53 (panne Fiskaly longue)**

- Fiskaly injoignable (réseau, délai dépassé, HTTP 401, 408, 429, 502, 503, 504) : le ticket reste en
  attente sans consommer ses 50 tentatives. Il est signé au premier passage de `pos-sign-pending`
  après le retour de Fiskaly.

**PR #55, version 0.8.0 (écarts carte et chèques)**

- Clôture : liste des opérations carte et chèques de la session, ouverte d'office en cas d'écart,
  avec les opérations au montant exact de l'écart.
- Correction du moyen de paiement par `pos_correct_payment_method`, tracée au JET et imprimée sur
  les X et Z. Règles : `docs/SPEC.md` §17.

**PR #57, version 0.9.0 (montant encaissé)**

- Clôture : « Corriger » propose le moyen ou le montant. Le montant réellement encaissé s'ajoute au
  ticket par `pos_correct_payment_amount`, tracé au JET et imprimé sur les X et Z. Règles :
  `docs/SPEC.md` §17.1.

**PR #58 (test et suivi)**

- Test e2e de la touche Échap rendu fiable. Ni la caisse, ni la base, ni les fonctions ne changent :
  pas de `deploy-supabase.yml` à lancer.

**PR #60, version 0.10.0 (opérations manquantes, signatures)**

- Clôture : « Ajouter une opération manquante » sur la carte et les chèques. Vente oubliée du jour :
  un vrai ticket est créé. Encaissement sans vente : ligne ajoutée au contrôle, tracée au JET et
  imprimée sur les X et Z. Règles : `docs/SPEC.md` §17.2.
- Fiskaly : l'enregistrement porte l'identifiant du ticket à chaque essai. Après une réponse perdue,
  la signature déjà faite est relue au lieu d'être refaite.
- Tickets `failed` : Réglages, « Signatures Fiskaly », compte par caisse et remise en file avec motif.

**PR #62, version 0.11.0 (paiement multiple)**

- Encaissement : bouton « Paiement multiple », montant libre ou partage en 2, 3 ou 4. Avant, l'écran
  refusait des espèces inférieures au reste et envoyait toujours la totalité au TPE.
- Le serveur acceptait déjà plusieurs règlements par ticket : seule la caisse change, plus une
  migration de version. Règles : `docs/SPEC.md` §12.10.

**PR #64 (points restants du suivi)**

- Fiskaly : l'ancien client ne suivait pas l'API réelle. Réécrit d'après la spécification officielle
  SIGN FR `2026-06-01` : `INTENTION` puis `TRANSACTION`, clés d'idempotence, mise en service de la
  caisse, recherche du ticket après 23 h. Nouveau secret `FISKALY_LOCATION_ID`. Règles :
  `docs/SPEC.md` §14.1.
- Clôtures Fiskaly : relevées, mais plus rattachées aux clôtures de la caisse.
- Tests SQL 02 et 08 : dates relatives au jour du test.
- Pont sous Linux : commandes d'installation, de mise à jour et de retour arrière du README réécrites.
- Pont en HTTPS : essai complet, test automatisé du paiement et des événements `wss`. Caddy n'est pas
  nécessaire.

**PR #65 (skills Claude Code)**

- Ajout de `CLAUDE.md` et des skills `grill-me` et `grilling`. Ni la caisse, ni la base, ni les fonctions
  ne changent. Publication Netlify sautée volontairement (`[skip netlify]`).

**PR #66 (suivi)**

- `history-days.spec.ts` : le code attendu suit la date reculée d'un jour. Le test échouait chaque
  1er janvier.

**PR #67 (export PDF des Z1)**

- Rapports, onglet Z1 : bouton « Tous les Z en PDF », un fichier par jour dans un dossier. ZIP du même
  dossier sur Firefox et Safari. Chaque Z1 sort en duplicata tracé au JET. Règles : `docs/SPEC.md`,
  écran Rapports.
- Ni migration ni Edge Function : pas de `deploy-supabase.yml` à lancer.

**PR #68 (suivi) et PR #69 (test du mode formation)**

- PR #68 : `docs/SUIVI.md` seul.
- PR #69 : le test e2e du mode formation attend l'événement `training_mode_end`. Ni la caisse, ni la
  base, ni les fonctions ne changent : rien à mettre à jour sur les postes.

## Décisions

- Clôtures Fiskaly non rattachées : Fiskaly ne documente pas la période couverte. Un rattachement
  deviné donnerait une preuve fausse.
- Recherche d'un ticket Fiskaly non concluante : erreur, jamais de nouvel envoi à l'aveugle, qui
  signerait deux fois le même ticket.

- CB débitée et total non réglé (0.11.0) : retour au panier permis en vente, brouillon conservé. Le
  client peut renoncer au second paiement. Une fois le total réglé, la feuille reste verrouillée.
- Raccourcis 1 à 5 coupés pendant la saisie d'un montant : un chiffre lancerait un débit sur le TPE.

- Moyen de paiement erroné : correction ajoutée au ticket, jamais de modification du paiement
  d'origine. Refus si le TPE a confirmé la carte.
- Opération manquante au contrôle (0.10.0) : une vente reçoit toujours un ticket. Sur une session
  périmée, une ligne équilibre le contrôle, puis le ticket se fait dans la session suivante avec
  « Déjà comptée avant ». Une ligne « hors vente » n'entre ni dans le chiffre d'affaires ni dans la TVA.
- Remise en file des tickets `failed` : jamais automatique, admin et motif obligatoires. La cause se
  corrige d'abord.
- Erreurs Fiskaly 403 et 500 : toujours comptées dans les 50 tentatives. Elles peuvent venir du
  contenu d'un ticket, qui bloquerait sinon sa caisse sans fin.
- Fusionner une PR peut modifier la base de production : la migration de la PR #52 était déjà en
  place avant `deploy-supabase.yml`. Cause probable, non confirmée : l'intégration GitHub de Supabase.
  Le 28/12/2026, `deploy-supabase.yml` lancé pendant le contrôle « Supabase Preview » de `b59e9b3` a
  échoué (`schema_migrations_pkey`, version `20261228100000` déjà enregistrée). Relancé après la fin
  de ce contrôle : réussi, base déjà à jour. Donc attendre la fin de « Supabase Preview » avant de
  lancer `deploy-supabase.yml`.
- Issue d'un paiement CB inconnue : « Réessayer » et « Fermer » restent bloqués tant que le caissier
  n'a pas confirmé avoir vérifié le TPE.
- CB débitée mais acompte refusé par le serveur : opération conservée. Seul un admin peut
  l'abandonner, avec un motif tracé au JET (`deposit_abandoned`).
- Le nouveau paquet du pont est copié à côté du dossier installé. Placé dedans, Node trouverait les
  modules manquants dans l'ancien `node_modules` et le contrôle passerait à tort.
- Montant encaissé (0.9.0) : le ticket et le chiffre d'affaires ne bougent pas. Refus sur espèces
  (comptées dans le tiroir), carte confirmée par le TPE et acompte. Ticket faux : remboursement puis
  nouvelle vente.

## Tests exécutés

| Contrôle                                                                         | Version   | Résultat                                |
| -------------------------------------------------------------------------------- | --------- | --------------------------------------- |
| CI (`ci`, `e2e`, Semgrep)                                                        | `9ef8cc7` | réussi                                  |
| Tests unitaires : core 192, app 221, scripts 38                                  | PR #49    | réussis                                 |
| Tests unitaires du pont : 67                                                     | PR #50    | réussis                                 |
| e2e en local                                                                     | PR #49    | 30 réussis, 3 ignorés (captures)        |
| Script d'installation, PowerShell 7 sous Linux                                   | PR #50    | réussi, services Windows simulés        |
| Paquet 0.2.2 : installation, paiement simulé 1 €                                 | `00b764d` | réussi, même environnement simulé       |
| Tests unitaires : app 224, scripts 46, core 192, pont 67                         | PR #52    | réussis                                 |
| e2e en local                                                                     | PR #52    | 30 réussis, 3 ignorés (captures)        |
| Test SQL 22, PostgreSQL 16 local                                                 | PR #52    | réussi, échoue avec l'ancienne fonction |
| CI (`ci`, `e2e`, Semgrep)                                                        | `734e0bd` | réussi                                  |
| Panne Fiskaly : tests unitaires, scripts 60                                      | PR #53    | réussis, 8 échouent avec l'ancien code  |
| CI (`ci`, `e2e`, Semgrep)                                                        | `59adbb0` | réussi                                  |
| Tests unitaires : core 198, app 224, pont 67, scripts 60                         | 0.8.0     | réussis                                 |
| e2e en local                                                                     | 0.8.0     | 31 réussis, 3 ignorés (captures)        |
| Test SQL 23, PostgreSQL 16 local                                                 | 0.8.0     | réussi                                  |
| Tests unitaires : core 201, app 224, pont 67, scripts 60                         | 0.9.0     | réussis                                 |
| e2e en local                                                                     | 0.9.0     | 32 réussis, 3 ignorés (captures)        |
| Tests SQL 23 et 24, PostgreSQL 16 local                                          | 0.9.0     | réussis                                 |
| CI (`ci`, `e2e`, Semgrep)                                                        | `6c4791d` | réussi, `e2e` à la relance              |
| CI (`ci`, `e2e`, Semgrep)                                                        | `ddc4ed6` | réussi                                  |
| Tests unitaires : core 205, app 224, pont 67, scripts 67                         | 0.10.0    | réussis                                 |
| e2e en local                                                                     | 0.10.0    | 35 réussis, 3 ignorés (captures)        |
| Tests SQL 22 à 26, PostgreSQL 16 local                                           | 0.10.0    | réussis                                 |
| CI (`ci`, `e2e`, Semgrep)                                                        | `03c83a8` | réussi                                  |
| Tests unitaires : core 205, app 230, pont 67, scripts 67                         | 0.11.0    | réussis                                 |
| e2e en local                                                                     | 0.11.0    | 36 réussis, 3 ignorés (captures)        |
| Migrations complètes, tests SQL 22 à 26, PostgreSQL 16                           | 0.11.0    | réussis                                 |
| CI (`ci`, `e2e`, Semgrep)                                                        | `74f70c0` | réussi                                  |
| Tests SQL 01 à 26, PostgreSQL 16 local (03 non jouable seul : vecteurs à coller) | PR #64    | réussis                                 |
| Corps Fiskaly validés contre la spécification `2026-06-01`                       | PR #64    | 7 sur 7 conformes                       |
| Tests unitaires : core 205, app 230, pont 68, scripts 80                         | PR #64    | réussis                                 |
| README Linux exécuté tel quel, conteneur, `systemctl` simulé                     | PR #64    | réussi                                  |
| Pont en HTTPS et `wss`, certificat d'une autorité de test, TPE simulé            | PR #64    | réussi                                  |
| CI (`ci`, `e2e`, Semgrep)                                                        | `e479c13` | réussi                                  |
| CI (`ci`, `e2e`, Semgrep)                                                        | `08008cf` | réussi                                  |
| CI (`ci`, `e2e`, Semgrep)                                                        | `279cf9b` | réussi                                  |
| Tests unitaires : app 248, scripts 80                                            | PR #67    | réussis                                 |
| e2e en local                                                                     | PR #67    | 37 réussis, 3 ignorés (captures)        |
| CI (`ci`, `e2e`, Semgrep)                                                        | `cbb22d3` | réussi                                  |
| CI (`ci`, `e2e`, Semgrep)                                                        | `d851a57` | `e2e` en échec, corrigé par la PR #69   |
| e2e en local                                                                     | PR #69    | 37 réussis, 3 ignorés (captures)        |
| CI (`ci`, `e2e`, Semgrep)                                                        | `6f421a8` | réussi                                  |

Échec intermittent de `sale.spec.ts:171` (touche Échap sur la feuille de paiement) : vu une fois
pendant la PR #49, puis deux fois de suite sur `6c4791d`, alors que le même code passait sur la PR #57.
Cause probable : Radix n'écoute Échap que quelques images après l'affichage de la feuille. Un appui
envoyé dans les deux premières images est perdu (reproduit en local, 9 fois sur 9), un second appui
ferme la feuille. À partir de 20 ms, tout passe. Le test appuie donc de nouveau si la feuille reste
ouverte (PR #58). La caisse n'est pas modifiée. La relance sur `6c4791d` a réussi sans changement de
code, et `e2e` passe sur `ddc4ed6`. Lien entre cette cause et l'échec en CI non prouvé.

Échec de `reports-training.spec.ts` (mode formation) : deux essais sur deux sur `d851a57`, qui ne change
que ce suivi. Cause : la sortie de formation masque le bandeau, puis journalise `training_mode_end` en
arrière-plan, et le test lisait le journal une seule fois, trop tôt. Même échec reproduit en local en
retardant l'envoi de 400 ms. Le test attend maintenant l'événement, 10 s au plus, et échoue toujours
s'il n'arrive jamais (vérifié). `e2e` passe sur `6f421a8` (PR #69).

**Jamais testé** : vrai Windows avec PowerShell 5.1, vrai TPE, pont Linux sur un vrai `systemd`, pont
en HTTPS depuis un iPad, appel en production des Edge Functions modifiées, correction ou ajout sur une
vraie clôture, signature par le vrai service Fiskaly, vente réglée par deux cartes sur le vrai TPE,
choix du dossier d'export des Z1 sous Windows (simulé en test unitaire).

## Prochaines actions

Essais selon `docs/BASCULE.md` : jamais de ticket d'essai sur `CHAUMONT-01`, ses tables sont
immuables. Utiliser `TEST-01`.

0. [x] Fusionner la PR #53, puis lancer `deploy-supabase.yml` : fait le 23/12/2026, sans migration.
       Version 0.8.0 : [x] PR #55 fusionnée, [x] base et fonctions déployées, [x] Netlify vérifié, le
       28/12/2026.
       Version 0.9.0 : [x] PR #57 fusionnée, [x] « Supabase Preview » terminé, [x] base et fonctions
       déployées, [x] Netlify vérifié, le 28/12/2026.
       Version 0.10.0 : [x] PR #60 fusionnée, [x] « Supabase Preview » terminé, [x] base et fonctions
       déployées, [x] Netlify vérifié, le 29/12/2026.
       Version 0.11.0 : [x] PR #62 fusionnée, [x] « Supabase Preview » terminé, [x] base et fonctions
       déployées, [x] Netlify vérifié, le 29/12/2026.
       PR #64 : [x] fusionnée, [x] « Supabase Preview » terminé, [x] fonctions déployées (aucune
       migration), [x] Netlify vérifié, le 31/12/2026.
       PR #67 : [x] fusionnée, [x] Netlify vérifié, le 02/01/2027. Ni migration ni fonction à déployer.
       PR #69 : [x] fusionnée, [x] Netlify vérifié, le 02/01/2027. Ni migration ni fonction à déployer.
       Reste en boutique, dans cet ordre :
       [ ] cliquer « Mettre à jour » sur chaque caisse, version attendue : 0.11.0,
       [ ] Réglages, « Signatures Fiskaly » : relever le nombre de tickets en échec et le message
       d'erreur, corriger la cause, puis remettre en file,
       [ ] session n°50, si elle est encore ouverte : comparer la liste carte au ticket de télécollecte,
       corriger la ligne fausse ou ajouter l'opération manquante qui explique les 2,18 €, vérifier que l'écart tombe à zéro, puis
       clôturer.

1. [ ] PC comptoir, caisse à l'arrêt : installer le pont 0.2.2 avec `windows-install.ps1`. Attendu :
       `Pont TPE 0.2.2 en service.`
2. [ ] Chaque caisse : dernière version publiée en service (bandeau « Mettre à jour », voir l'action 0).
3. [ ] Caisse, Réglages, « Tester la connexion ». Attendu : `OK · v0.2.2`.
4. [ ] Vrai TPE, paiement de 1 € envoyé directement au pont : `docs/TPE-CAISSE-AP.md` §6. Noter les
       trames au §8 du même document.
5. [ ] Vrai TPE : un paiement annulé, puis un paiement avec le réseau coupé pendant la saisie du code.
       Sur `TEST-01` : un ticket réglé par deux cartes, 1 € chacune. Attendu : deux débits sur le TPE,
       deux lignes carte sur le ticket. À réussir avant tout ticket à deux cartes sur `CHAUMONT-01`.
6. [ ] Envoyer un ticket par e-mail et ouvrir une valorisation d'inventaire. Cela contrôle
       `pos-send-receipt` et `pos-inventory-valuation` en production.
7. [ ] Contrôler `pos-admin-invoice` à la prochaine facture réelle.
8. [ ] Fiskaly TEST : clés et `FISKALY_LOCATION_ID`, puis `docs/BASCULE.md`, J-5.
9. [ ] PC comptoir, Chrome ou Edge : Rapports, Z1, « Tous les Z en PDF ». Attendu : un dossier
       `Z1_<caisse>` avec un PDF par jour clôturé, totaux identiques au Z affiché. Chaque Z exporté est
       tracé au JET.

En cas d'échec du pont : relancer le script avec `-Rollback`.

## Blocages

Aucun côté code. Les actions 0 à 6 demandent un accès au PC comptoir, aux caisses et au TPE.

## Points connus, non traités

- Fiskaly : format conforme à la spécification, mais aucun appel réel, faute de clés TEST. Trois points
  à faire valider par Fiskaly avant `live` : ticket envoyé en retard sans mode `REPLAY`, TVA à 0 % en
  `NOT_SUBJECT`, carte en `OTHER` (`docs/SPEC.md` §14.1, `docs/BASCULE.md`, J-5).
- Clôtures Fiskaly non rattachées à `pos_closings` : attend une réponse de Fiskaly sur leur période.
- Tickets `failed` en production : nombre inconnu. À lire dans Réglages, « Signatures Fiskaly »
  (disponible depuis la 0.10.0).
