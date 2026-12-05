"use client";

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { getBrowserClient } from "@/lib/supabase/client";
import { LocalFriends, friendsKind, type Friend, type FriendPresence, type FriendsService, type PartyInvite } from "@/game/net/friends";
import { SupabaseFriends } from "@/game/net/friendsSupabase";

const NO_FRIENDS: Friend[] = [];
const NO_INVITES: PartyInvite[] = [];
const unsubscribed = () => {};

/**
 * Owns the friends service for the whole play page: mount it once, high up
 * (it must keep publishing your status while you're in a match), and hand
 * `service` to <FriendsPanel> and <InviteToast>.
 *
 * `partyTransport` is the same value page.tsx gives IronHorizonClient, so
 * friends follow the same rule as parties: Supabase when signed in, the
 * tab loopback for the offline guest in dev, nothing for a guest on a live build.
 */
export function useFriendsService({
  userId,
  callsign,
  partyTransport,
  status,
}: {
  userId: string | null;
  callsign: string;
  partyTransport: "supabase" | "local" | null;
  /** Your presence for friends (see myPresence()); null = just online. */
  status: FriendPresence | null;
}): FriendsService | null {
  const kind = friendsKind(partyTransport);
  // The offline guest is "offline" in every tab: give each tab its own id.
  const [tabId] = useState(() => `dev-${Math.random().toString(36).slice(2, 10)}`);

  const service = useMemo<FriendsService | null>(() => {
    if (kind === "local") return new LocalFriends(tabId, callsign);
    if (kind === "supabase" && userId) {
      const client = getBrowserClient();
      return client ? new SupabaseFriends(client, userId) : null;
    }
    return null;
  }, [kind, userId, callsign, tabId]);

  useEffect(() => {
    if (!service) return;
    service.start().catch((e) => console.warn("[friends] could not start", e));
    return () => service.close();
  }, [service]);

  const statusKey = JSON.stringify(status);
  useEffect(() => {
    service?.setMyStatus(statusKey === "null" ? null : (JSON.parse(statusKey) as FriendPresence));
  }, [service, statusKey]);

  return service;
}

/** Live friend list (sorted, with presence). */
export function useFriendList(service: FriendsService | null): Friend[] {
  const subscribe = useCallback((cb: () => void) => service?.onFriends(cb) ?? unsubscribed, [service]);
  return useSyncExternalStore(
    subscribe,
    () => service?.friends() ?? NO_FRIENDS,
    () => NO_FRIENDS,
  );
}

/** Live, unexpired party invites, newest first. */
export function useInvites(service: FriendsService | null): PartyInvite[] {
  const subscribe = useCallback((cb: () => void) => service?.onInvites(cb) ?? unsubscribed, [service]);
  return useSyncExternalStore(
    subscribe,
    () => service?.invites() ?? NO_INVITES,
    () => NO_INVITES,
  );
}
