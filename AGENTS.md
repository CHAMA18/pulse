# AGENTS.md

## Firestore: never replace a document by accident

A Firestore REST `PATCH` **without** `updateMask` replaces the whole document: every
field not in the request body is deleted. That happened once here and stripped 19
pharmacy profiles down to a single field.

Rules:

- **Never** send `PATCH .../documents/{collection}/{id}` without
  `updateMask.fieldPaths=...` — one entry per field you intend to change.
- **Never** call the Admin SDK's `set()` on an existing document without `merge`.
  Prefer `update()` / `{ merge: true }`.
- Run one-off data repairs through the guarded tool, not ad-hoc curl/fetch:

  ```bash
  node scripts/firestore-repair.mjs <plan.json>            # dry run: export + diff
  node scripts/firestore-repair.mjs <plan.json> --apply    # export, masked write, verify
  ```

  It exports every target document to `backups/` (gitignored, `0600`, with a
  `.sha256`) before writing, derives the mask from the fields in the plan, refuses
  empty masks, and re-reads each document afterwards to prove no unplanned field
  was dropped or changed. `--apply` is required for any write.

- Plan format: `examples/firestore-repair.plan.json`. Fields under `set` are the
  only ones touched; `expect` adds preconditions checked before the write.
- Deleting profiles uses the same export-first path:
  `node scripts/firestore-repair.mjs --delete <plan.json> --apply` (plan: `{ "collection", "reason", "ids" }`).
- If a write fails verification, restore from the export:
  `node scripts/firestore-repair.mjs --restore backups/<file>.json --apply`
- Read-only checks (dry run) are always safe; run one before any `--apply`.

Tests for the guard: `node --experimental-strip-types --test tests/firestore-repair-guard.test.ts`
(also part of `npm test`).
