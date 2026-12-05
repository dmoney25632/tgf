"use client";

import { useEffect, useState } from "react";
import { Users, X } from "lucide-react";
import type { FriendsService, MyParty } from "@/game/net/friends";
import { uiSound } from "@/components/game/ui-sound";
import { FriendsPanel } from "./friends-panel";
import { useFriendList } from "./use-friends";

/**
 * The lobby's "Friends" pill (LobbyView's `social` slot): online count at a
 * glance, the full panel in a side sheet.
 */
export function FriendsButton({
  service,
  onJoin,
  myParty,
  signInHref,
}: {
  service: FriendsService | null;
  onJoin: (code: string) => void;
  myParty?: MyParty | null;
  signInHref?: string;
}) {
  const [open, setOpen] = useState(false);
  const friends = useFriendList(service);
  const online = friends.filter((f) => f.status === "accepted" && f.presence).length;
  const requests = friends.filter((f) => f.status === "pending" && f.incoming).length;

  useEffect(() => {
    if (!open) return;
    const k = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [open]);

  return (
    <>
      <button
        type="button"
        onClick={() => (uiSound("click"), setOpen(true))}
        className="inline-flex h-11 items-center gap-2 rounded-full border border-white/15 px-4 text-sm transition-colors hover:border-white/40"
      >
        <Users className="size-4" /> Friends
        {online > 0 && <span className="rounded-full bg-white px-1.5 text-[10px] font-bold text-black">{online}</span>}
        {requests > 0 && <span className="size-2 rounded-full bg-amber-300" aria-label={`${requests} friend requests`} />}
      </button>
      {open && (
        <div className="fixed inset-0 z-50 flex justify-end bg-black/60 backdrop-blur-sm" onClick={() => setOpen(false)}>
          <div role="dialog" aria-label="Friends" className="relative h-full w-full max-w-sm overflow-y-auto bg-neutral-950 p-4" onClick={(e) => e.stopPropagation()}>
            <button type="button" onClick={() => setOpen(false)} aria-label="Close" className="absolute top-4 right-4 z-10 grid h-8 w-8 place-items-center rounded-full text-neutral-400 hover:bg-white/10 hover:text-white">
              <X className="size-4" />
            </button>
            <FriendsPanel
              service={service}
              myParty={myParty}
              signInHref={signInHref}
              onJoin={(code) => {
                setOpen(false);
                onJoin(code);
              }}
            />
          </div>
        </div>
      )}
    </>
  );
}
