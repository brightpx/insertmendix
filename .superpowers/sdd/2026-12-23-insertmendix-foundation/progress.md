# SDD ledger — plan: docs/superpowers/plans/2026-12-23-insertmendix-foundation.md

## Setup
- New repository initialized at D:\insertmendix with the design and plan committed first (fe1254e).
- Ruling: subagent `model` is omitted from dispatches — the subagent tool contract forbids setting a model unless the owner asks for one.

## Pre-flight scan

### Task pairs sharing files or interfaces
| Tasks | Produced → consumed | Finding |
|---|---|---|
| 2 → 8,9,10 | id module → insert, staging, UI | consistent |
| 3 → 8,9 | SQL builder → insert, staging | consistent |
| 4 → 5,8,9 | MendixDb + metadata → API, insert, staging | consistent |
| 5 → 6,8,9,10 | connection/catalog API → frontend and later routes | consistent |
| 7 → 8,10 | rows types → insert API, insert panel | consistent: frontend types are a local mirror |
| 8 → 10 | insert API → insert panel | consistent |
| 9 → 10 | staging/mxcli API → insert panel | consistent |

### Per-task self-agreement
| Task | Finding |
|---|---|
| 1 | clean |
| 2 | clean |
| 3 | clean |
| 4 | clean |
| 5 | clean |
| 6 | clean |
| 7 | clean |
| 8 | clean |
| 9 | clean |
| 10 | clean |
| 11 | clean |

Rulings:
- Ruling: the plan is executed subagent-driven, matching the nine plans of the createwidget conversion. Cost if wrong: slower than native, but reviewed per task.

## Tasks
