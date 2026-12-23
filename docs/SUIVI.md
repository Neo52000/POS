# Suivi du chantier

État au 23/12/2026. À mettre à jour avant chaque pause ou changement de session. Au retour, vérifier
l'état réel du dépôt, puis reprendre à la première étape non cochée.

## Objectif

Fiabiliser la caisse (ventes, acomptes, factures, données lues) et le pont TPE, puis installer le
pont 0.2.2 sur le PC comptoir et le valider sur le vrai TPE.

## Où on en est

| Élément                  | État                                                                           |
| ------------------------ | ------------------------------------------------------------------------------ |
| Branche par défaut       | `claude/pos-nf525-papeterie-lkcvsl`, commit `00b764d` (il n'y a pas de `main`) |
| Branche de travail       | `claude/keen-turing-b15cw3`                                                    |
| PR #49 (fiabilité)       | fusionnée, `162fe81`                                                           |
| PR #50 (déploiement TPE) | fusionnée, `00b764d`                                                           |
| Caisse (Netlify)         | `00b764d` publié en production le 23/12/2026 à 08:39 UTC                       |
| Edge Functions (Pos)     | toutes redéployées depuis `162fe81` par `deploy-supabase.yml`                  |
| Base Pos                 | à jour, aucune migration en attente lors de ce déploiement                     |
| Pont TPE                 | paquet 0.2.2 prêt, **installation sur le PC comptoir non confirmée**           |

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

## Décisions

- Issue d'un paiement CB inconnue : « Réessayer » et « Fermer » restent bloqués tant que le caissier
  n'a pas confirmé avoir vérifié le TPE.
- CB débitée mais acompte refusé par le serveur : opération conservée. Seul un admin peut
  l'abandonner, avec un motif tracé au JET (`deposit_abandoned`).
- Le nouveau paquet du pont est copié à côté du dossier installé. Placé dedans, Node trouverait les
  modules manquants dans l'ancien `node_modules` et le contrôle passerait à tort.

## Tests exécutés

| Contrôle                                         | Version   | Résultat                          |
| ------------------------------------------------ | --------- | --------------------------------- |
| CI (`ci`, `e2e`, Semgrep)                        | `9ef8cc7` | réussi                            |
| Tests unitaires : core 192, app 221, scripts 38  | PR #49    | réussis                           |
| Tests unitaires du pont : 67                     | PR #50    | réussis                           |
| e2e en local                                     | PR #49    | 30 réussis, 3 ignorés (captures)  |
| Script d'installation, PowerShell 7 sous Linux   | PR #50    | réussi, services Windows simulés  |
| Paquet 0.2.2 : installation, paiement simulé 1 € | `00b764d` | réussi, même environnement simulé |

Un échec isolé de `sale.spec.ts:171` (touche Échap sur la feuille de paiement) a été vu une fois
pendant la PR #49. Non reproduit en 88 répétitions, cause inconnue.

**Jamais testé** : vrai Windows avec PowerShell 5.1, vrai TPE, pont en HTTPS, commandes Linux du
README du pont, appel en production des Edge Functions modifiées.

## Prochaines actions

Essais selon `docs/BASCULE.md` : jamais de ticket d'essai sur `CHAUMONT-01`, ses tables sont
immuables. Utiliser `TEST-01`.

1. [ ] PC comptoir, caisse à l'arrêt : installer le pont 0.2.2 avec `windows-install.ps1`. Attendu :
       `Pont TPE 0.2.2 en service.`
2. [ ] Chaque caisse : cliquer sur « Mettre à jour » dans le bandeau de nouvelle version.
3. [ ] Caisse, Réglages, « Tester la connexion ». Attendu : `OK · v0.2.2`.
4. [ ] Vrai TPE, paiement de 1 € envoyé directement au pont : `docs/TPE-CAISSE-AP.md` §6. Noter les
       trames au §8 du même document.
5. [ ] Vrai TPE : un paiement annulé, puis un paiement avec le réseau coupé pendant la saisie du code.
6. [ ] Envoyer un ticket par e-mail et ouvrir une valorisation d'inventaire. Cela contrôle
       `pos-send-receipt` et `pos-inventory-valuation` en production.
7. [ ] Contrôler `pos-admin-invoice` à la prochaine facture réelle.

En cas d'échec du pont : relancer le script avec `-Rollback`.

## Blocages

Aucun côté code. Les actions 1 à 6 demandent un accès au PC comptoir, aux caisses et au TPE.

## Points connus, non traités

- `pos_today_transactions` : liste des tickets du jour soumise au plafond de lignes PostgREST (1000
  par défaut). La valeur en production n'a pas été vérifiée.
- `pos-sign-pending` : la boucle s'arrête à la première signature encore en attente, toutes caisses
  confondues. Une caisse bloquée peut retarder les autres.
- `pos-send-receipt` : toute erreur de lecture du ticket est renvoyée comme `NOT_FOUND`, même une
  panne.
- `ci.yml`, `ENGINEERING.md`, `ARCHITECTURE.md` et `BASCULE.md` citent une branche `main` qui
  n'existe pas. La doc annonce aussi des migrations automatiques à la fusion. Le chemin vérifié est
  le workflow manuel `deploy-supabase.yml`, qui applique les migrations et déploie les fonctions.
