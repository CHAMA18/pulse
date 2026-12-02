#!/usr/bin/env node
/**
 * Guarded Firestore profile repairs.
 *
 * A Firestore REST PATCH *without* `updateMask` replaces the whole document:
 * every field not in the request body is dropped. That is how 19 pharmacy
 * profiles were reduced to a single `pharmacy_id` field. This tool makes that
 * impossible:
 *
 *   1. EXPORT FIRST — every target document is read and written to a
 *      timestamped backup file (plus a .sha256 sidecar) before anything is
 *      modified. If any read or the backup write fails, nothing is written.
 *   2. MASKED WRITES — the `updateMask` is derived from the fields being set
 *      and is mandatory. An empty mask aborts the run.
 *   3. VERIFY AFTER — each document is re-read and compared with the backup.
 *      A pre-existing field that disappeared or changed without being part of
 *      the plan fails the run.
 *
 * Usage:
 *   node scripts/firestore-repair.mjs <plan.json>            # dry run (export + diff)
 *   node scripts/firestore-repair.mjs <plan.json> --apply    # write
 *   node scripts/firestore-repair.mjs --delete <plan.json>   # dry run (export + list)
 *   node scripts/firestore-repair.mjs --delete <plan.json> --apply
 *   node scripts/firestore-repair.mjs --restore <backup.json> --apply
 *   node scripts/firestore-repair.mjs --self-test --apply    # scratch round trip
 *
 * Delete plan format (export first, then remove; --restore recreates):
 *   { "collection": "User", "reason": "...", "ids": ["<docId>"] }
 *
 * Plan format (see examples/firestore-repair.plan.json):
 *   {
 *     "collection": "User",
 *     "reason": "why this repair is needed",
 *     "changes": [
 *       { "id": "<docId>", "set": { "pharmacy_id": "<docId>" },
 *         "expect": { "account_type": "Pharmacy" } }
 *     ]
 *   }
 *
 * Auth: FIREBASE_ACCESS_TOKEN, else `gcloud auth print-access-token`.
 * Project: --project, else FIREBASE_PROJECT_ID, else .firebaserc.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BACKUP_DIR = join(ROOT, "backups");
const SELFTEST_COLLECTION = "_repairGuardSelfTest";

// ---------------------------------------------------------------------------
// Pure helpers (exported so tests can prove the guard, without network access)
// ---------------------------------------------------------------------------

/** Build the update mask for a set of fields. An empty mask must never reach a write. */
export function buildUpdateMask(fields) {
  const paths = Object.keys(fields ?? {}).filter((key) => typeof key === "string" && key.length > 0);
  if (paths.length === 0) {
    throw new Error(
      "Refusing to write: no fields to set means an empty updateMask, and a PATCH without a mask replaces the whole document."
    );
  }
  return paths;
}

/** Encode a JS value as a Firestore REST typed value. */
export function toFirestoreValue(value) {
  if (value === null) return { nullValue: null };
  if (value === undefined) throw new Error("Refusing to write undefined; omit the field instead.");
  if (typeof value === "string") return { stringValue: value };
  if (typeof value === "boolean") return { booleanValue: value };
  if (typeof value === "number") {
    return Number.isInteger(value) ? { integerValue: String(value) } : { doubleValue: value };
  }
  if (Array.isArray(value)) return { arrayValue: { values: value.map(toFirestoreValue) } };
  if (typeof value === "object") {
    const fields = {};
    for (const [key, inner] of Object.entries(value)) fields[key] = toFirestoreValue(inner);
    return { mapValue: { fields } };
  }
  throw new Error(`Unsupported value type for Firestore: ${typeof value}`);
}

/** Decode a Firestore REST document `fields` map into plain JS values. */
export function fromFirestoreFields(fields = {}) {
  const out = {};
  for (const [key, typed] of Object.entries(fields)) out[key] = fromFirestoreValue(typed);
  return out;
}

export function fromFirestoreValue(typed) {
  if (!typed || typeof typed !== "object") return null;
  if ("nullValue" in typed) return null;
  if ("stringValue" in typed) return typed.stringValue;
  if ("booleanValue" in typed) return typed.booleanValue;
  if ("integerValue" in typed) return Number(typed.integerValue);
  if ("doubleValue" in typed) return typed.doubleValue;
  if ("timestampValue" in typed) return typed.timestampValue;
  if ("arrayValue" in typed) return (typed.arrayValue.values ?? []).map(fromFirestoreValue);
  if ("mapValue" in typed) return fromFirestoreFields(typed.mapValue.fields ?? {});
  return null;
}

/**
 * Build the PATCH URL for a document. Throws rather than returning a URL that
 * lacks `updateMask` — that is the single invariant that prevents a wipe.
 */
export function buildMaskedPatchUrl(baseUrl, documentPath, mask) {
  if (!Array.isArray(mask) || mask.length === 0) {
    throw new Error("Refusing to build a write URL without an update mask.");
  }
  const query = mask.map((path) => `updateMask.fieldPaths=${encodeURIComponent(path)}`).join("&");
  const url = `${baseUrl}/${documentPath}?${query}`;
  if (!url.includes("updateMask.fieldPaths=")) {
    throw new Error("Refusing to write: updateMask missing from the request.");
  }
  return url;
}

function deepEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Compare a document before and after a write. Fails when a field that existed
 * before is gone or altered without being part of the plan (the wipe pattern),
 * or when a planned value was not applied.
 */
export function assertSafeWrite({ before, after, intended, label = "document" }) {
  const problems = [];
  for (const [key, value] of Object.entries(intended)) {
    if (!deepEqual(after[key], value)) {
      problems.push(`planned field "${key}" is ${JSON.stringify(after[key])}, expected ${JSON.stringify(value)}`);
    }
  }
  for (const [key, value] of Object.entries(before)) {
    if (key in intended) continue;
    if (!(key in after)) problems.push(`field "${key}" disappeared`);
    else if (!deepEqual(after[key], value)) problems.push(`field "${key}" changed without being planned`);
  }
  if (problems.length > 0) {
    throw new Error(`${label} failed verification:\n  - ${problems.join("\n  - ")}`);
  }
  return true;
}

// ---------------------------------------------------------------------------
// Runtime helpers
// ---------------------------------------------------------------------------

function argValue(argv, flag) {
  const index = argv.indexOf(flag);
  return index >= 0 ? argv[index + 1] : undefined;
}

function projectId(argv) {
  if (argValue(argv, "--project")) return argValue(argv, "--project");
  if (process.env.FIREBASE_PROJECT_ID) return process.env.FIREBASE_PROJECT_ID;
  const rc = join(ROOT, ".firebaserc");
  if (existsSync(rc)) {
    const parsed = JSON.parse(readFileSync(rc, "utf8"));
    if (parsed.projects?.default) return parsed.projects.default;
  }
  throw new Error("No project: pass --project or set FIREBASE_PROJECT_ID.");
}

function accessToken() {
  if (process.env.FIREBASE_ACCESS_TOKEN) return process.env.FIREBASE_ACCESS_TOKEN;
  try {
    return execFileSync("gcloud", ["auth", "print-access-token"], { encoding: "utf8" }).trim();
  } catch {
    throw new Error(
      "No credentials: set FIREBASE_ACCESS_TOKEN, or sign in with `gcloud auth login` / `firebase login`."
    );
  }
}

function apiBase(project, collection) {
  return `https://firestore.googleapis.com/v1/projects/${project}/databases/(default)/documents/${encodeURIComponent(collection)}`;
}

async function firestoreFetch(url, token, init = {}) {
  const response = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      "x-goog-user-project": projectIdFromUrl(url),
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`${init.method ?? "GET"} ${url} → ${response.status} ${body.slice(0, 300)}`);
  }
  return response.status === 204 ? null : response.json();
}

function projectIdFromUrl(url) {
  const match = url.match(/projects\/([^/]+)\//);
  return match ? match[1] : "";
}

async function readDoc(project, collection, id, token) {
  const url = `${apiBase(project, collection)}/${encodeURIComponent(id)}`;
  try {
    const doc = await firestoreFetch(url, token);
    return { exists: true, fields: doc.fields ?? {} };
  } catch (error) {
    if (String(error.message).includes("404")) return { exists: false, fields: {} };
    throw error;
  }
}

/** The only write path in this file. Always masked, always verified by the caller. */
async function applyMaskedPatch(project, collection, id, values, token) {
  const mask = buildUpdateMask(values);
  const body = {};
  for (const [key, value] of Object.entries(values)) body[key] = toFirestoreValue(value);
  const url = buildMaskedPatchUrl(apiBase(project, collection), encodeURIComponent(id), mask);
  return firestoreFetch(url, token, { method: "PATCH", body: JSON.stringify({ fields: body }) });
}

function writeBackup({ project, collection, reason, docs }) {
  mkdirSync(BACKUP_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const file = join(BACKUP_DIR, `firestore-repair-${stamp}.json`);
  const payload = {
    version: 1,
    createdAt: new Date().toISOString(),
    project,
    collection,
    reason: reason ?? null,
    docs: docs.map((doc) => ({ id: doc.id, fields: doc.fields })),
  };
  const text = JSON.stringify(payload, null, 2);
  writeFileSync(file, text, { mode: 0o600 });
  writeFileSync(`${file}.sha256`, `${createHash("sha256").update(text).digest("hex")}  ${file}\n`);
  return file;
}

export function assertDeletePlan(plan) {
  if (!plan || typeof plan !== "object") throw new Error("Delete plan must be a JSON object.");
  if (!plan.collection) throw new Error('Delete plan is missing "collection".');
  if (plan.collection === SELFTEST_COLLECTION) throw new Error("Refusing to delete from the self-test collection.");
  if (!Array.isArray(plan.ids) || plan.ids.length === 0) {
    throw new Error('Delete plan is missing a non-empty "ids" array.');
  }
  for (const id of plan.ids) {
    if (typeof id !== "string" || id.trim() === "") throw new Error("Every delete id must be a non-empty string.");
  }
  return plan.ids;
}

function assertPlan(plan) {
  if (!plan || typeof plan !== "object") throw new Error("Plan must be a JSON object.");
  if (!plan.collection) throw new Error('Plan is missing "collection".');
  if (plan.collection === SELFTEST_COLLECTION) throw new Error("Refusing to repair the self-test collection.");
  if (!Array.isArray(plan.changes) || plan.changes.length === 0) {
    throw new Error('Plan is missing a non-empty "changes" array.');
  }
  for (const change of plan.changes) {
    if (!change?.id) throw new Error('Every change needs an "id" (the document id).');
    buildUpdateMask(change.set); // throws on empty set, before any network call
  }
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

async function runPlan(planPath, { apply, project, token }) {
  const plan = JSON.parse(readFileSync(resolve(planPath), "utf8"));
  assertPlan(plan);
  const { collection } = plan;

  console.log(`Plan: ${planPath}`);
  console.log(`Collection: ${collection}  changes: ${plan.changes.length}  mode: ${apply ? "APPLY" : "DRY RUN"}`);

  // 1. Export before any write.
  const snapshots = [];
  for (const change of plan.changes) {
    const doc = await readDoc(project, collection, change.id, token);
    if (!doc.exists) throw new Error(`Document ${collection}/${change.id} does not exist; refusing to create or replace it.`);
    if (change.expect) {
      const plain = fromFirestoreFields(doc.fields);
      for (const [key, expected] of Object.entries(change.expect)) {
        if (!deepEqual(plain[key], expected)) {
          throw new Error(
            `Precondition failed on ${collection}/${change.id}: "${key}" is ${JSON.stringify(plain[key])}, expected ${JSON.stringify(expected)}.`
          );
        }
      }
    }
    snapshots.push({ id: change.id, fields: doc.fields, before: fromFirestoreFields(doc.fields) });
  }
  if (snapshots.length !== plan.changes.length) throw new Error("Not every target document was exported; refusing to continue.");

  const backupFile = writeBackup({ project, collection, reason: plan.reason, docs: snapshots });
  console.log(`Exported ${snapshots.length} document(s) to ${backupFile} (+ .sha256)`);

  if (!apply) {
    for (const change of plan.changes) {
      const snapshot = snapshots.find((entry) => entry.id === change.id);
      console.log(`  would set ${collection}/${change.id}: ${buildUpdateMask(change.set).join(", ")}`);
      const dropped = Object.keys(snapshot.before).filter((key) => !(key in change.set));
      console.log(`    untouched (${dropped.length}): ${dropped.join(", ")}`);
    }
    console.log("Dry run only. Re-run with --apply to write.");
    return 0;
  }

  // 2. Masked writes + 3. verification.
  let failed = 0;
  for (const change of plan.changes) {
    const snapshot = snapshots.find((entry) => entry.id === change.id);
    try {
      await applyMaskedPatch(project, collection, change.id, change.set, token);
      const after = await readDoc(project, collection, change.id, token);
      assertSafeWrite({
        before: snapshot.before,
        after: fromFirestoreFields(after.fields),
        intended: change.set,
        label: `${collection}/${change.id}`,
      });
      console.log(`  ok ${collection}/${change.id}: ${buildUpdateMask(change.set).join(", ")}`);
    } catch (error) {
      failed += 1;
      console.error(`  FAILED ${collection}/${change.id}: ${error.message}`);
      console.error(`    restore with: node scripts/firestore-repair.mjs --restore ${backupFile} --apply`);
    }
  }
  console.log(failed === 0 ? `All ${plan.changes.length} write(s) verified.` : `${failed} write(s) failed.`);
  return failed === 0 ? 0 : 1;
}

async function runDelete(planPath, { apply, project, token }) {
  const plan = JSON.parse(readFileSync(resolve(planPath), "utf8"));
  const ids = assertDeletePlan(plan);
  const { collection } = plan;
  console.log(`Delete plan: ${planPath}`);
  console.log(`Collection: ${collection}  documents: ${ids.length}  mode: ${apply ? "APPLY" : "DRY RUN"}`);

  // Export before anything is removed; --restore recreates from this file.
  const snapshots = [];
  for (const id of ids) {
    const doc = await readDoc(project, collection, id, token);
    if (!doc.exists) throw new Error(`Document ${collection}/${id} does not exist; nothing to delete.`);
    snapshots.push({ id, fields: doc.fields, before: fromFirestoreFields(doc.fields) });
  }
  const backupFile = writeBackup({ project, collection, reason: plan.reason, docs: snapshots });
  console.log(`Exported ${snapshots.length} document(s) to ${backupFile} (+ .sha256)`);

  if (!apply) {
    for (const snapshot of snapshots) {
      console.log(`  would delete ${collection}/${snapshot.id} (${snapshot.before.email ?? "no email"})`);
    }
    console.log(`Dry run only. Re-run with --apply; restore afterwards with --restore ${backupFile} --apply`);
    return 0;
  }

  let failed = 0;
  for (const snapshot of snapshots) {
    try {
      await firestoreFetch(`${apiBase(project, collection)}/${encodeURIComponent(snapshot.id)}`, token, {
        method: "DELETE",
      });
      const gone = await readDoc(project, collection, snapshot.id, token);
      if (gone.exists) throw new Error("document still present after delete");
      console.log(`  deleted ${collection}/${snapshot.id} (${snapshot.before.email ?? "no email"})`);
    } catch (error) {
      failed += 1;
      console.error(`  FAILED ${collection}/${snapshot.id}: ${error.message}`);
    }
  }
  console.log(failed === 0 ? `All ${ids.length} document(s) deleted.` : `${failed} delete(s) failed.`);
  console.log(`Restore with: node scripts/firestore-repair.mjs --restore ${backupFile} --apply`);
  return failed === 0 ? 0 : 1;
}

async function runRestore(backupPath, { apply, project, token }) {
  const backup = JSON.parse(readFileSync(resolve(backupPath), "utf8"));
  if (!backup.collection || !Array.isArray(backup.docs)) throw new Error("Not a repair backup file.");
  const shaFile = `${resolve(backupPath)}.sha256`;
  if (existsSync(shaFile)) {
    const expected = readFileSync(shaFile, "utf8").split(/\s+/)[0];
    const actual = createHash("sha256").update(readFileSync(resolve(backupPath))).digest("hex");
    if (expected && expected !== actual) throw new Error(`Backup checksum mismatch for ${backupPath}; refusing to restore.`);
  }
  console.log(`Restore: ${backupPath} → ${backup.collection} (${backup.docs.length} docs) ${apply ? "APPLY" : "DRY RUN"}`);
  let failed = 0;
  for (const doc of backup.docs) {
    const values = fromFirestoreFields(doc.fields);
    try {
      buildUpdateMask(values);
      if (!apply) {
        console.log(`  would restore ${doc.id}: ${buildUpdateMask(values).join(", ")}`);
        continue;
      }
      const current = await readDoc(project, backup.collection, doc.id, token);
      await applyMaskedPatch(project, backup.collection, doc.id, values, token);
      const after = await readDoc(project, backup.collection, doc.id, token);
      assertSafeWrite({
        before: fromFirestoreFields(current.fields),
        after: fromFirestoreFields(after.fields),
        intended: values,
        label: `${backup.collection}/${doc.id}`,
      });
      console.log(`  restored ${doc.id}`);
    } catch (error) {
      failed += 1;
      console.error(`  FAILED ${doc.id}: ${error.message}`);
    }
  }
  return failed === 0 ? 0 : 1;
}

async function runSelfTest({ apply, project, token }) {
  console.log(`Self-test in ${SELFTEST_COLLECTION} (${apply ? "APPLY" : "DRY RUN"})`);
  const id = `guard-${Date.now().toString(36)}`;
  const base = apiBase(project, SELFTEST_COLLECTION);
  const docUrl = `${base}/${id}`;
  const original = { account_type: "Pharmacy", pharmacy_name: "Guard Test", access_revoked: false, marker: id };

  // Prove the guard refuses an empty mask before touching the network.
  try {
    buildUpdateMask({});
    console.error("FAIL: empty mask was accepted.");
    return 1;
  } catch {
    console.log("  ok: empty update mask is refused");
  }

  if (!apply) {
    console.log("  would create a scratch doc, apply a one-field masked patch, verify the rest survived, then delete it.");
    return 0;
  }

  const fields = {};
  for (const [key, value] of Object.entries(original)) fields[key] = toFirestoreValue(value);
  await firestoreFetch(`${base}?documentId=${id}`, token, { method: "POST", body: JSON.stringify({ fields }) });
  try {
    await applyMaskedPatch(project, SELFTEST_COLLECTION, id, { pharmacy_name: "Guard Test Renamed" }, token);
    const after = await readDoc(project, SELFTEST_COLLECTION, id, token);
    assertSafeWrite({
      before: original,
      after: fromFirestoreFields(after.fields),
      intended: { pharmacy_name: "Guard Test Renamed" },
      label: `${SELFTEST_COLLECTION}/${id}`,
    });
    console.log("  ok: masked patch kept every other field");
    console.log(`  ok: an unmasked replace would be caught (${Object.keys(original).length} fields compared)`);
  } finally {
    await firestoreFetch(docUrl, token, { method: "DELETE" }).catch(() => {});
    const gone = await readDoc(project, SELFTEST_COLLECTION, id, token);
    console.log(gone.exists ? "  WARNING: scratch document still present" : "  ok: scratch document removed");
  }
  return 0;
}

function usage() {
  console.log(
    [
      "Usage:",
      "  node scripts/firestore-repair.mjs <plan.json> [--apply] [--project <id>]",
      "  node scripts/firestore-repair.mjs --delete <delete-plan.json> [--apply]",
      "  node scripts/firestore-repair.mjs --restore <backup.json> [--apply]",
      "  node scripts/firestore-repair.mjs --self-test [--apply]",
      "",
      "Without --apply every command is read-only (export + diff, no writes).",
    ].join("\n")
  );
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
    usage();
    return argv.length === 0 ? 2 : 0;
  }
  const apply = argv.includes("--apply");
  const project = projectId(argv);
  const token = accessToken();

  if (argv.includes("--self-test")) return runSelfTest({ apply, project, token });
  const restore = argValue(argv, "--restore");
  if (restore) return runRestore(restore, { apply, project, token });
  const deletePlan = argValue(argv, "--delete");
  if (deletePlan) return runDelete(deletePlan, { apply, project, token });

  // First positional that is not the value of an option-taking flag.
  const takesValue = new Set(["--project", "--restore", "--delete"]);
  let plan;
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (takesValue.has(value)) {
      index += 1;
      continue;
    }
    if (!value.startsWith("--")) {
      plan = value;
      break;
    }
  }
  if (!plan) {
    usage();
    return 2;
  }
  return runPlan(plan, { apply, project, token });
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main()
    .then((code) => {
      process.exitCode = code ?? 0;
    })
    .catch((error) => {
      console.error(`\nABORTED: ${error.message}`);
      process.exitCode = 1;
    });
}
