import { partyCodeIn } from "./redirects";

/**
 * "Sign in to join party K7QX2": shown on the auth pages when `next` is an
 * invite (the form's footer link to the other form keeps it too).
 */
export function PartyHint({ next, mode }: { next: string; mode: "login" | "signup" }) {
  const code = partyCodeIn(next);
  if (!code) return null;
  return (
    <p className="w-full max-w-sm rounded-lg border border-border bg-card px-3 py-2 text-center text-sm text-muted-foreground">
      {mode === "login" ? "Sign in" : "Create an account"} to join party <span className="font-mono font-bold tracking-[0.2em] text-foreground">{code}</span>.
    </p>
  );
}
