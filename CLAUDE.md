# CLAUDE.md

Caisse soumise à la NF525. Contexte : `README.md`, `docs/`.

<!-- JARVIS:SKILLS:START -->

## JARVIS — SKILLS WORKFLOW

### Avant

- **Décision importante** (architecture, données, sécurité, coût) : `/grill-me` pour éprouver le plan avant de coder. Déclenchement manuel. Inutile pour une correction simple. Attendu avant tout changement touchant un ticket, une clôture, le chaînage, l'archivage, un paiement ou une migration.

### Pendant

- **Prudence maximale** : aucune modification d'un document fiscal émis, aucune désactivation d'un contrôle, aucune transaction réelle, aucune autre skill sans validation.

### Après

- `pnpm lint`, `pnpm format:check`, `pnpm typecheck`, `pnpm test`, `pnpm build`. Si la chaîne fiscale est concernée : `pnpm verify-chain` et `pnpm verify-archive` sur des données de test.

<!-- JARVIS:SKILLS:END -->
