import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import {
  readRememberedPharmacyRole,
  rememberPharmacyRole,
} from "../src/lib/pharmacy-role-cache.ts";

function installStorage(): Map<string, string> {
  const entries = new Map<string, string>();
  (globalThis as { window?: unknown }).window = {
    localStorage: {
      getItem: (key: string) => entries.get(key) ?? null,
      setItem: (key: string, value: string) => {
        entries.set(key, value);
      },
      removeItem: (key: string) => {
        entries.delete(key);
      },
    },
  };
  return entries;
}

afterEach(() => {
  delete (globalThis as { window?: unknown }).window;
});

test("a confirmed role is remembered per account, never across accounts", () => {
  installStorage();
  rememberPharmacyRole("owner-uid", "owner");
  rememberPharmacyRole("cashier-uid", "cashier");
  assert.equal(readRememberedPharmacyRole("owner-uid"), "owner");
  assert.equal(readRememberedPharmacyRole("cashier-uid"), "cashier");
  assert.equal(readRememberedPharmacyRole("unknown-uid"), undefined);
});

test("a role change overwrites what was remembered", () => {
  installStorage();
  rememberPharmacyRole("uid", "cashier");
  rememberPharmacyRole("uid", "owner");
  assert.equal(readRememberedPharmacyRole("uid"), "owner");
});

test("unknown, corrupt or absent values never invent a role", () => {
  const entries = installStorage();
  rememberPharmacyRole("uid", "admin");
  rememberPharmacyRole("uid", "");
  assert.equal(readRememberedPharmacyRole("uid"), undefined);
  entries.set("pulse.pharmacy-role.v1:uid", "<script>");
  assert.equal(readRememberedPharmacyRole("uid"), undefined);
});

test("without a browser it answers undefined instead of throwing", () => {
  assert.equal(readRememberedPharmacyRole("uid"), undefined);
  assert.doesNotThrow(() => rememberPharmacyRole("uid", "owner"));
});
