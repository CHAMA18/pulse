"use client";

/* ------------------------------------------------------------------ */
/* Remembered pharmacy role                                            */
/* ------------------------------------------------------------------ */
/* The role pill and the navigation come from the Firestore profile.    */
/* When that read fails (offline, a blocked request, a suspended tab)   */
/* the console falls back to the least-privilege cashier pages — which  */
/* must not also relabel an owner as a cashier. The last role the       */
/* server confirmed for this account is remembered per uid, so a failed  */
/* read keeps the role the user already proved instead of downgrading    */
/* the label.                                                          */

const KEY_PREFIX = "pulse.pharmacy-role.v1:";

const KNOWN_ROLES = ["owner", "manager", "pharmacist", "technician", "cashier"] as const;

export type RememberedPharmacyRole = (typeof KNOWN_ROLES)[number];

function knownRole(value: unknown): RememberedPharmacyRole | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  return (KNOWN_ROLES as readonly string[]).includes(normalized)
    ? (normalized as RememberedPharmacyRole)
    : undefined;
}

/** Records the role the server confirmed for this account. */
export function rememberPharmacyRole(uid: string, role: string): void {
  if (!uid) return;
  const known = knownRole(role);
  if (!known) return;
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(KEY_PREFIX + uid, known);
  } catch {
    /* remembering is best-effort; the profile read stays authoritative */
  }
}

/** The last confirmed role for this account, if one was remembered. */
export function readRememberedPharmacyRole(uid: string): RememberedPharmacyRole | undefined {
  if (!uid) return undefined;
  if (typeof window === "undefined") return undefined;
  try {
    return knownRole(window.localStorage.getItem(KEY_PREFIX + uid));
  } catch {
    return undefined;
  }
}
