import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assertDeletePlan,
  assertSafeWrite,
  buildMaskedPatchUrl,
  buildUpdateMask,
  fromFirestoreFields,
  toFirestoreValue,
} from "../scripts/firestore-repair.mjs";

const BASE = "https://firestore.googleapis.com/v1/projects/p/databases/(default)/documents/User";

test("a repair with no fields is refused before any write", () => {
  assert.throws(() => buildUpdateMask({}), /empty updateMask/i);
  assert.throws(() => buildUpdateMask(undefined), /empty updateMask/i);
});

test("every write URL carries an explicit update mask", () => {
  assert.throws(() => buildMaskedPatchUrl(BASE, "abc", []), /without an update mask/i);

  const url = buildMaskedPatchUrl(BASE, "abc", ["pharmacy_id", "role"]);
  assert.match(url, /updateMask\.fieldPaths=pharmacy_id/);
  assert.match(url, /updateMask\.fieldPaths=role/);
  assert.match(url, /\?updateMask\.fieldPaths=/);
});

test("the verification catches a whole-document replacement", () => {
  const before = {
    account_type: "Pharmacy",
    email: "owner@example.com",
    role: "owner",
    pharmacy_name: "Mathew Pharmacy",
    pharmacy_id: "abc",
  };
  // This is the shape of the incident: only the intended field survived.
  const wiped = { pharmacy_id: "abc" };

  assert.throws(
    () => assertSafeWrite({ before, after: wiped, intended: { pharmacy_id: "abc" } }),
    /field "account_type" disappeared[\s\S]*field "email" disappeared/
  );
});

test("a correctly masked write passes verification", () => {
  const before = { pharmacy_id: "abc", email: "owner@example.com", role: "owner" };
  const after = { ...before, pharmacy_id: "def" };
  assert.equal(assertSafeWrite({ before, after, intended: { pharmacy_id: "def" } }), true);
});

test("unplanned changes to surviving fields are reported", () => {
  const before = { pharmacy_id: "abc", role: "owner" };
  const after = { pharmacy_id: "abc", role: "cashier" };
  assert.throws(
    () => assertSafeWrite({ before, after, intended: { pharmacy_id: "abc" } }),
    /role"? changed without being planned/
  );
});

test("a delete plan cannot be empty or point at the self-test collection", () => {
  assert.throws(() => assertDeletePlan({ collection: "User", ids: [] }), /non-empty "ids"/);
  assert.throws(() => assertDeletePlan({ ids: ["a"] }), /missing "collection"/);
  assert.throws(() => assertDeletePlan({ collection: "_repairGuardSelfTest", ids: ["a"] }), /self-test/);
  assert.deepEqual(assertDeletePlan({ collection: "User", ids: ["a", "b"] }), ["a", "b"]);
});

test("values round-trip through the REST encoding", () => {
  const plain = {
    name: "Mathew Pharmacy",
    approved: true,
    count: 3,
    ratio: 1.5,
    nothing: null,
    tags: ["a", "b"],
    nested: { city: "Lusaka" },
  };
  const fields = {};
  for (const [key, value] of Object.entries(plain)) fields[key] = toFirestoreValue(value);
  assert.deepEqual(fromFirestoreFields(fields), plain);
  assert.throws(() => toFirestoreValue(undefined), /undefined/);
});
