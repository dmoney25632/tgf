// Relative so the Node test runner can load it.
import { safeNext } from "../../lib/supabase/validation";

/**
 * Where an auth email lands after confirming: /auth/confirm, then on to
 * `next` (an invite like /play/iron-horizon?room=K7QX2 survives the trip).
 */
export function confirmRedirectUrl(site: string, next: unknown): string {
  return `${site}/auth/confirm?next=${encodeURIComponent(safeNext(next))}`;
}

/**
 * Sign-up remembers `next` here for a while, so "Resend confirmation" (a
 * form that only knows the email) still sends the player back to their party.
 */
export const NEXT_COOKIE = "tgf_auth_next";
export const NEXT_COOKIE_MAX_AGE = 60 * 60 * 24;

/** Party code in a `next` path, for the "Signing in to join party K7QX2" hint. */
export function partyCodeIn(next: unknown): string | null {
  const path = safeNext(next, "");
  const q = path.indexOf("?");
  if (q < 0) return null;
  const room = new URLSearchParams(path.slice(q + 1)).get("room");
  return room && /^[A-Z0-9]{5}$/.test(room) ? room : null;
}
