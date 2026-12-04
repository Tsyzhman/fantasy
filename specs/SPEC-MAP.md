# Specification map

This catalog lists the specifications that govern Fantasy Scout. Follow
[`AGENTS.md`](../AGENTS.md) and the [agent guide](../docs/development/AGENT_GUIDE.md)
to find work status in the workflow configured for the checkout.

## Current canon

| Document | Responsibility |
|---|---|
| [FEAT-011 Sports Live](modules/machete/FEAT-011-sports-live.md) | Personal round scores and rank-neighbour ownership across Sports football tournaments |
| [FEAT-016 Personal agent access](modules/agents/FEAT-016-personal-agent-api.md) | Active: personal keys, profile management, authorization and HTTP/MCP operations |
| [FEAT-017 Personal squad workflows](modules/agents/FEAT-017-squad-workflows.md) | Active: versioned personal workflows, transfer previews and idempotent execution |
| [FEAT-015-league-strength.md](modules/machete/FEAT-015-league-strength.md) | Active: league-season Massey team strength, xG coverage and played schedule difficulty |
| [FEAT-014-passing-networks.md](modules/mixerr/FEAT-014-passing-networks.md) | Retired in 0.4.9. Historical passing-network contract. |
| [PROP-002-editorial-sport-design.md](common/PROP-002-editorial-sport-design.md) | Active: Midnight Scout / Pressbox, shared UI and independent theme/density preferences |
| [specs/common/INFRA-006-continuous-deployment.md](common/INFRA-006-continuous-deployment.md) | Active: verified second web version, graceful traffic switch, compatible online migrations, one rollback and one verified full backup |
| [specs/common/PROP-001-workflow-validation.md](common/PROP-001-workflow-validation.md) | Active: explicit workflow modes, local validator contracts and mirrored-client parity |
| [specs/modules/machete/FEAT-008-platform-transfer-trends.md](modules/machete/FEAT-008-platform-transfer-trends.md) | Active: platform-only squad changes against the latest published round, per league |
| [specs/modules/franchises/FEAT-005-franchise-analytics.md](modules/franchises/FEAT-005-franchise-analytics.md) | Active: franchise analytics, calendar ranges, complete personal histories, freezes and xFP |
| [specs/modules/machete/FEAT-006-sports-popularity.md](modules/machete/FEAT-006-sports-popularity.md) | Active: Sports popularity ratings, ownership and transfers |
| [specs/modules/telegram/FEAT-007-deadline-assistant.md](modules/telegram/FEAT-007-deadline-assistant.md) | Active: Telegram linking, subscriptions and deadline reports |
| [specs/modules/telegram/INFRA-005-deadline-pipeline.md](modules/telegram/INFRA-005-deadline-pipeline.md) | Active: deadline campaigns, freshness and delivery |
| [specs/modules/machete/INFRA-004-sorareinside-starters.md](modules/machete/INFRA-004-sorareinside-starters.md) | Active: hourly SorareInside refresh, nearest future match, scoped identity matching and complete last-played XI fallback |
| [FEAT-016: Virtual Fantasy League](modules/betting/FEAT-001-virtual-league.md) | Retired in 0.4.9. Historical league and ledger contract. |
| [specs/common/main.md](common/main.md) | Product purpose, audience, modes, and boundaries |
| [specs/common/FEAT-009-session-authentication.md](common/FEAT-009-session-authentication.md) | Active: atomic sign-in limits, one-time setup, internal redirects and session retention |
| [specs/common/structure.md](common/structure.md) | Runtime, modules, namespaces, code ownership, and bounded release transport |
| [specs/modules/machete/FEAT-001-global-ranking-strategy.md](modules/machete/FEAT-001-global-ranking-strategy.md) | Active: Squad global ranking, contest rules, player identity and displayed forecast comparisons |
| [specs/modules/machete/FEAT-002-global-strategy-formula.md](modules/machete/FEAT-002-global-strategy-formula.md) | Active: formula K and strategyScore |
| [specs/modules/machete/FEAT-003-squad-player-card.md](modules/machete/FEAT-003-squad-player-card.md) | Active: Squad field card “Contact sheet”, actions and themes |
| [specs/modules/machete/FEAT-004-rotation-risk.md](modules/machete/FEAT-004-rotation-risk.md) | Active: RR on the history of starts and rests, reliable selection |

Typed specifications were imported from the original project documents. Historical inputs remain in `docs/archive/planning/`; current navigation starts at `docs/README.md`.

## Existing product documents

These files stay as authored project documentation. They are not typed Prist specifications and were not rewritten during adoption.

| Document | Use |
|---|---|
| [docs/product/PRODUCT_BRIEF.md](../docs/product/PRODUCT_BRIEF.md) | Product reality, personas, in/out of scope |
| [README.md](../README.md) | Stack, local run, useful routes, checks |
| [docs/reference/ARCHITECTURE.md](../docs/reference/ARCHITECTURE.md) | Modes, module map, data flows |
| [docs/reference/DATA_MODEL.md](../docs/reference/DATA_MODEL.md) | Prisma model groups |
| [docs/reference/API_ROUTES.md](../docs/reference/API_ROUTES.md) | HTTP routes |
| [docs/development/LOCAL_DEVELOPMENT.md](../docs/development/LOCAL_DEVELOPMENT.md) | Local Postgres and app startup |
| [docs/operations/DEPLOYMENT.md](../docs/operations/DEPLOYMENT.md) | Production deploy |
| [docs/operations/DOCKER_PRODUCTION.md](../docs/operations/DOCKER_PRODUCTION.md) | Container runtime |
| [docs/reference/FANTASY_SCORING.md](../docs/reference/FANTASY_SCORING.md) | Scoring behaviour |
| [docs/integrations/MACHETE_FOTMOB_IMPORT.md](../docs/integrations/MACHETE_FOTMOB_IMPORT.md) | FotMob ingestion |
| [docs/integrations/SPORTS_RU_FANTASY_SYNC.md](../docs/integrations/SPORTS_RU_FANTASY_SYNC.md) | Sports.ru prices |
| [docs/archive/planning/GLOBAL_STRATEGY_SPEC.md](../docs/archive/planning/GLOBAL_STRATEGY_SPEC.md) | Source for FEAT-001, 2026-09-06 |
| [docs/archive/planning/GLOBAL_STRATEGY_FORMULA_RECOMMENDATIONS.md](../docs/archive/planning/GLOBAL_STRATEGY_FORMULA_RECOMMENDATIONS.md) | Source for FEAT-002, 2026-09-06 |
| [docs/research/KHL_FANTASY_FEASIBILITY_2026-09-06.md](../docs/research/KHL_FANTASY_FEASIBILITY_2026-09-06.md) | Research report, not a typed product spec yet |

## Next typed specs

Register a PROP, FEAT, or INFRA when a change needs an independently owned contract.

## KHL (isolated beta module)

- [FEAT-011-khl-module-and-rules.md](modules/khl/FEAT-011-khl-module-and-rules.md)
- [FEAT-012-khl-squad.md](modules/khl/FEAT-012-khl-squad.md) - active; separate readiness gates are preserved
- [FEAT-013-khl-projections-and-optimizer.md](modules/khl/FEAT-013-khl-projections-and-optimizer.md) - active; separate readiness gates are preserved
- [INFRA-001-khl-data-ingestion.md](modules/khl/INFRA-001-khl-data-ingestion.md) - active; separate readiness gates are preserved
- [INFRA-002-khl-storage-and-api.md](modules/khl/INFRA-002-khl-storage-and-api.md) - active; separate readiness gates are preserved
- [INFRA-003-khl-fonbet-odds.md](modules/khl/INFRA-003-khl-fonbet-odds.md)

Implementation and production gates: [KHL status](../docs/guides/KHL_IMPLEMENTATION_STATUS.md).
