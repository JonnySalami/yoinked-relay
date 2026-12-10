# Agent Instructions

Before making any changes or writing code in this repository, read these two files in order:

1. [`HANDOFF.md`](./HANDOFF.md) — Current project state, active phase, task board, guardrails, and dual-agent operating protocol.
2. [`FRAMEWORK.md`](./FRAMEWORK.md) — Frozen Blueprint v0.3 specification (single source of truth for all contracts, invariants, schemas, and phased exit criteria).

## Session Rules

- **Single source of truth:** Follow `FRAMEWORK.md` strictly. Do not duplicate specification prose into chat, `HANDOFF.md`, or this file.
- **One phase per pass:** Execute only the active phase from `HANDOFF.md` and `FRAMEWORK.md`. Do not start Phase `N + 1` until Phase `N` passes `npm run typecheck`, `npm test`, and its exit criteria.
- **Manual review gate:** Do not commit or push until `npm run typecheck`, `npm test`, and human verification pass.
- **Update before handoff:** Before finishing a session or handing off between Claude Code and Antigravity, update `HANDOFF.md` (Current State, Task Board checkboxes, Guardrails if needed, and Session Log).
