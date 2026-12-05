"use client";

import { useEffect, useRef } from "react";
import { Users, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { uiSound } from "@/components/game/ui-sound";
import type { FriendsService } from "@/game/net/friends";
import { useInvites } from "./use-friends";

/**
 * Incoming party invites as a small stack in the corner: Join or Dismiss.
 * Mount once wherever the player can act on it (lobby, party screen); pass
 * `hidden` during a match so it doesn't cover the HUD (invites wait, and
 * expire after a few minutes).
 */
export function InviteToast({
  service,
  onJoin,
  currentCode,
  hidden,
  className,
}: {
  service: FriendsService | null;
  /** Join the party (e.g. enterParty(code, false, choice)). */
  onJoin: (code: string) => void;
  /** Your party's code: invites to it are dropped silently. */
  currentCode?: string | null;
  hidden?: boolean;
  className?: string;
}) {
  const invites = useInvites(service);
  const visible = invites.filter((i) => i.code !== currentCode).slice(0, 3);
  const newest = visible[0]?.id;
  const seen = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (hidden || !newest || seen.current === newest) return;
    seen.current = newest;
    uiSound("select");
  }, [newest, hidden]);

  if (!service || hidden || visible.length === 0) return null;

  return (
    <div className={cn("pointer-events-none fixed right-4 bottom-4 z-[60] grid w-[min(22rem,calc(100vw-2rem))] gap-2", className)} aria-live="polite">
      {visible.map((inv) => (
        <div key={inv.id} role="status" className="pointer-events-auto flex items-center gap-3 rounded-2xl border border-white/15 bg-neutral-950/95 px-4 py-3 text-neutral-100 shadow-2xl backdrop-blur">
          <Users className="size-5 shrink-0 text-neutral-400" />
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-bold">{inv.fromName}</p>
            <p className="text-xs text-neutral-400">
              invites you to party <span className="font-mono font-bold tracking-[0.2em] text-neutral-200">{inv.code}</span>
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              uiSound("deploy");
              service.dismissInvite(inv.id);
              onJoin(inv.code);
            }}
            className="h-9 shrink-0 rounded-full bg-white px-4 text-sm font-bold text-black transition-transform hover:scale-[1.03]"
          >
            Join
          </button>
          <button
            type="button"
            onClick={() => {
              uiSound("click");
              service.dismissInvite(inv.id);
            }}
            className="grid h-8 w-8 shrink-0 place-items-center rounded-full text-neutral-500 transition-colors hover:bg-white/10 hover:text-white"
            aria-label={`Dismiss invite from ${inv.fromName}`}
            title="Dismiss"
          >
            <X className="size-4" />
          </button>
        </div>
      ))}
    </div>
  );
}
