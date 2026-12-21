/*
 * Admin preview hint.
 *
 * Public visitors should pay nothing for the admin preview bar: no bar,
 * no session request. So AdminPage leaves a local hint when it confirms
 * an authenticated session, and the preview bar only verifies the
 * session with the server when that hint exists. The hint alone never
 * shows the bar; the server session decides.
 */

const HINT_KEY = "image-to-link:admin-session";
const HIDDEN_KEY = "image-to-link:admin-preview-hidden";

function storage(kind: "local" | "session"): Storage | null {
  try {
    return kind === "local" ? window.localStorage : window.sessionStorage;
  } catch {
    return null;
  }
}

export function markAdminSessionHint(): void {
  storage("local")?.setItem(HINT_KEY, "1");
}

export function clearAdminSessionHint(): void {
  storage("local")?.removeItem(HINT_KEY);
  storage("session")?.removeItem(HIDDEN_KEY);
}

export function hasAdminSessionHint(): boolean {
  return storage("local")?.getItem(HINT_KEY) === "1";
}

export function isAdminPreviewHidden(): boolean {
  return storage("session")?.getItem(HIDDEN_KEY) === "1";
}

export function setAdminPreviewHidden(hidden: boolean): void {
  const store = storage("session");
  if (!store) return;
  if (hidden) {
    store.setItem(HIDDEN_KEY, "1");
  } else {
    store.removeItem(HIDDEN_KEY);
  }
}
