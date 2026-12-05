"use client";

import Link from "next/link";
import { useState } from "react";
import { Check, LogIn, Search, Send, UserPlus, Users, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { uiSound } from "@/components/game/ui-sound";
import {
  canInvite,
  describeFriend,
  friendlyError,
  isCallsign,
  joinableCode,
  type FoundPlayer,
  type Friend,
  type FriendsService,
  type MyParty,
} from "@/game/net/friends";
import { useFriendList } from "./use-friends";

const sfxClick = () => uiSound("click");

const smallBtn =
  "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border border-white/15 px-3 text-xs font-bold transition-colors hover:border-white/40 disabled:cursor-not-allowed disabled:opacity-50";
const primaryBtn = "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full bg-white px-3 text-xs font-bold text-black transition-transform hover:scale-[1.03] disabled:opacity-50";
const iconBtn = "grid h-8 w-8 shrink-0 place-items-center rounded-full text-neutral-500 transition-colors hover:bg-white/10 hover:text-white";
const sectionLabel = "font-mono text-[10px] tracking-[0.25em] text-neutral-500 uppercase";

/**
 * Friends: find by callsign and add, answer requests, see who's online and
 * what they're doing, join their party or invite them to yours.
 * Self-contained: the caller only wires `onJoin` and `myParty`.
 */
export function FriendsPanel({
  service,
  onJoin,
  myParty,
  signInHref = "/login?next=/play/iron-horizon",
  className,
}: {
  /** From useFriendsService(); null = guest on a live build. */
  service: FriendsService | null;
  /** Join a friend's party by room code (e.g. enterParty(code, false, choice)). */
  onJoin: (code: string) => void;
  /** Your current party, to offer "Invite" (and hide "Join" for your own party). */
  myParty?: MyParty | null;
  signInHref?: string;
  className?: string;
}) {
  const friends = useFriendList(service);
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<FoundPlayer | null | "none">(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<{ text: string; error?: boolean } | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);

  if (!service) {
    return (
      <div className={cn("rounded-2xl border border-white/15 bg-white/[0.04] p-4", className)}>
        <Header online={0} />
        <p className="mt-3 text-sm text-neutral-400">Sign in to add friends, see when they&apos;re online and join their parties.</p>
        <Link href={signInHref} onClick={sfxClick} className={cn(primaryBtn, "mt-3 h-10 px-4 text-sm")}>
          <LogIn className="size-4" /> Sign in
        </Link>
      </div>
    );
  }

  const run = async (key: string, fn: () => Promise<string | void>) => {
    setBusy(key);
    setNote(null);
    try {
      const msg = await fn();
      if (msg) setNote({ text: msg });
    } catch (e) {
      uiSound("error");
      setNote({ text: friendlyError(e), error: true });
    } finally {
      setBusy(null);
    }
  };

  const incoming = friends.filter((f) => f.status === "pending" && f.incoming);
  const rest = friends.filter((f) => !(f.status === "pending" && f.incoming));
  const online = friends.filter((f) => f.status === "accepted" && f.presence).length;
  const accepted = friends.filter((f) => f.status === "accepted").length;
  const already = found && found !== "none" ? friends.find((f) => f.id === found.id) : undefined;

  return (
    <div className={cn("flex min-h-0 flex-col rounded-2xl border border-white/15 bg-white/[0.04] p-4", className)}>
      <Header online={online} total={accepted} />

      <form
        className="mt-3 flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          const q = query.trim();
          if (!isCallsign(q)) {
            uiSound("error");
            setFound(null);
            return setNote({ text: "Callsigns are 3-16 letters, digits, _ or -.", error: true });
          }
          void run("search", async () => {
            const p = await service.search(q);
            setFound(p ?? "none");
          });
        }}
      >
        <input
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setFound(null);
          }}
          maxLength={16}
          placeholder="Callsign"
          aria-label="Find a player by callsign"
          autoComplete="off"
          spellCheck={false}
          className="h-10 min-w-0 flex-1 rounded-xl border border-white/15 bg-transparent px-3 text-sm outline-none placeholder:text-neutral-600 focus:border-white/60"
        />
        <button type="submit" disabled={busy === "search"} className={cn(smallBtn, "h-10 px-4")} aria-label="Find">
          <Search className="size-4" /> Find
        </button>
      </form>

      {found === "none" && <p className="mt-2 text-xs text-neutral-400">No player called “{query.trim()}”.</p>}
      {found && found !== "none" && (
        <div className="mt-2 flex items-center gap-2 rounded-xl border border-white/10 px-3 py-2">
          <p className="min-w-0 flex-1 truncate text-sm font-bold">{found.callsign}</p>
          {found.id === service.selfId ? (
            <span className="text-xs text-neutral-500">That&apos;s you</span>
          ) : already ? (
            <span className="text-xs text-neutral-500">{already.status === "accepted" ? "Already friends" : describeFriend(already)}</span>
          ) : (
            <button
              type="button"
              disabled={busy === "add"}
              className={primaryBtn}
              onClick={() =>
                void run("add", async () => {
                  sfxClick();
                  const r = await service.add(found.callsign);
                  setFound(null);
                  setQuery("");
                  uiSound("select");
                  return r === "accepted" || r === "friends" ? `You and ${found.callsign} are now friends.` : `Request sent to ${found.callsign}.`;
                })
              }
            >
              <UserPlus className="size-3.5" /> Add
            </button>
          )}
        </div>
      )}

      {note && <p className={cn("mt-2 text-xs", note.error ? "text-red-300" : "text-neutral-300")}>{note.text}</p>}

      <div className="mt-3 min-h-0 flex-1 overflow-y-auto">
        {incoming.length > 0 && (
          <section aria-label="Friend requests" className="mb-3">
            <p className={sectionLabel}>Requests</p>
            <ul className="mt-1.5 grid gap-1.5">
              {incoming.map((f) => (
                <li key={f.id} className="flex items-center gap-2 rounded-xl border border-white/10 px-3 py-2">
                  <p className="min-w-0 flex-1 truncate text-sm font-bold">{f.callsign}</p>
                  <button type="button" disabled={!!busy} className={primaryBtn} onClick={() => void run(f.id, async () => (sfxClick(), service.accept(f.id)))}>
                    <Check className="size-3.5" /> Accept
                  </button>
                  <button type="button" disabled={!!busy} className={smallBtn} onClick={() => void run(f.id, async () => (sfxClick(), service.decline(f.id)))}>
                    Decline
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}

        <section aria-label="Friends">
          {rest.length === 0 ? (
            <p className="py-4 text-center text-sm text-neutral-500">
              {service.kind === "local" ? "Open the game in another tab: it shows up here as a nearby (dev) friend." : "No friends yet. Find someone by callsign."}
            </p>
          ) : (
            <ul className="grid gap-1">
              {rest.map((f) => (
                <FriendRow
                  key={f.id}
                  friend={f}
                  myParty={myParty}
                  busy={busy === f.id}
                  confirming={confirmRemove === f.id}
                  onJoin={(code) => {
                    uiSound("select");
                    onJoin(code);
                  }}
                  onInvite={() =>
                    void run(f.id, async () => {
                      sfxClick();
                      await service.invite(f.id, myParty!.code);
                      return `Invite sent to ${f.callsign}.`;
                    })
                  }
                  onRemove={() => {
                    if (confirmRemove !== f.id) return setConfirmRemove(f.id);
                    setConfirmRemove(null);
                    void run(f.id, async () => (sfxClick(), service.remove(f.id)));
                  }}
                  onCancelRemove={() => setConfirmRemove(null)}
                />
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}

function Header({ online, total }: { online: number; total?: number }) {
  return (
    <div className="flex items-center gap-2">
      <Users className="size-4 text-neutral-400" />
      <h2 className="text-sm font-black tracking-[0.2em] uppercase">Friends</h2>
      {total !== undefined && total > 0 && (
        <span className="ml-auto font-mono text-[10px] tracking-[0.2em] text-neutral-500 uppercase">
          {online}/{total} online
        </span>
      )}
    </div>
  );
}

function FriendRow({
  friend: f,
  myParty,
  busy,
  confirming,
  onJoin,
  onInvite,
  onRemove,
  onCancelRemove,
}: {
  friend: Friend;
  myParty?: MyParty | null;
  busy: boolean;
  confirming: boolean;
  onJoin: (code: string) => void;
  onInvite: () => void;
  onRemove: () => void;
  onCancelRemove: () => void;
}) {
  const code = joinableCode(f, myParty);
  const invitable = canInvite(f, myParty);
  const state = f.status === "pending" ? null : (f.presence?.state ?? "offline");
  const inMyParty = !!myParty && f.presence?.partyCode === myParty.code;
  return (
    <li className="group flex items-center gap-2 rounded-xl px-2 py-1.5 hover:bg-white/[0.04]" onMouseLeave={confirming ? onCancelRemove : undefined}>
      <span
        aria-hidden
        className={cn(
          "size-2 shrink-0 rounded-full",
          state === "online" && "bg-emerald-400",
          state === "in_party" && "bg-sky-400",
          state === "in_match" && "bg-amber-400",
          (state === "offline" || state === null) && "bg-neutral-700",
        )}
      />
      <span className="min-w-0 flex-1">
        <span className={cn("block truncate text-sm font-bold", !f.presence && "text-neutral-400")}>{f.callsign}</span>
        <span className="block truncate text-xs text-neutral-500">
          {inMyParty ? "In your party" : describeFriend(f)}
          {code && " · "}
          {code && (
            <button type="button" onClick={() => onJoin(code)} className="font-bold text-white underline-offset-2 hover:underline">
              Join
            </button>
          )}
        </span>
      </span>
      {invitable && (
        <button type="button" disabled={busy} onClick={onInvite} className={smallBtn} title={`Invite ${f.callsign} to your party`}>
          <Send className="size-3.5" /> Invite
        </button>
      )}
      {confirming ? (
        <button type="button" disabled={busy} onClick={onRemove} className={cn(smallBtn, "border-red-400/40 text-red-200 hover:border-red-400")}>
          {f.status === "pending" ? "Cancel request" : "Remove"}
        </button>
      ) : (
        <button
          type="button"
          onClick={onRemove}
          className={cn(iconBtn, "opacity-0 group-hover:opacity-100 focus-visible:opacity-100", f.status === "pending" && "opacity-100")}
          aria-label={f.status === "pending" ? `Cancel request to ${f.callsign}` : `Remove ${f.callsign}`}
          title={f.status === "pending" ? "Cancel request" : "Remove friend"}
        >
          <X className="size-3.5" />
        </button>
      )}
    </li>
  );
}
