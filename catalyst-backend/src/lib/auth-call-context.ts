import { AsyncLocalStorage } from "node:async_hooks";

type AuthCallContext = {
  /** True for Catalyst's own /login (and setup recovery) calling signInEmail. */
  internalSignIn?: boolean;
};

const storage = new AsyncLocalStorage<AuthCallContext>();

/**
 * Mark a server-side `signInEmail` call whose caller already enforces the
 * sign-in policy (banned/locked check, IP rate limit, failure counting,
 * audit logging). Better Auth's before/after hooks skip the catch-all policy
 * for these calls so failures are not counted twice.
 */
export function runInternalSignIn<T>(fn: () => Promise<T>): Promise<T> {
  return storage.run({ internalSignIn: true }, fn);
}

export function isInternalSignIn(): boolean {
  return storage.getStore()?.internalSignIn === true;
}
