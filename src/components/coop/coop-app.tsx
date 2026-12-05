"use client";

import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { OPERATORS } from "@/game/survival/config";
import { resolveWeaponId } from "@/game/weapons/weapons";
import { COOP_MAPS, coopMission } from "@/game/net/ids";
import { makeRoomCode, type NetTransport, type PeerMeta, type RoomMeta, type RoomSettings, type TransportStatus } from "@/game/net/transport";
import {
  BUILD_ID,
  PARTY,
  acceptLaunch,
  currentHost,
  duplicateTabVerdict,
  joinVerdict,
  launchRoster,
  nextAccepted,
  partyMembers,
  readControl,
  rosterEntries,
  shouldClaimHost,
  shouldStepDown,
  startState,
  type JoinVerdict,
  type PartyControl,
  type PartyInfo,
} from "@/game/net/partyState";
import { CoopGame, type CoopLaunch, type CoopLoadout } from "./coop-game";
import { NET_END_TEXT, matchJoinState, requestLateJoin, type NetEndReason } from "@/game/net/lateJoin";
import { LobbyView, type LobbyMember, type LobbyNotice, type LobbyPrimary } from "@/components/game/lobby-view";
import type { PlayMode } from "@/components/game/mode-summary";
import { defaultCharacter } from "@/game/character";
import {
  WORLD_CHANNEL,
  WORLD_COUNTDOWN_MS,
  WORLD_RECHECK_MS,
  WORLD_SCAN_MS,
  firstSync,
  listingMeta,
  rankWorldRooms,
  readListings,
  worldMergeTarget,
  type WorldListing,
} from "@/game/net/world";

const LOADOUT_KEY = "tgf.iron-horizon.coop";
/** Offline dev: one player id per tab, kept across reloads so a reload rejoins as the same player. */
const DEV_ID_KEY = "tgf.coop.dev-id";
/** The party this tab hosted, so a reload takes the room back (sessionStorage: per tab). */
const HOSTED_KEY = "tgf.coop.hosted";
const DEFAULT_SETTINGS: RoomSettings = { mapId: COOP_MAPS[0]?.id ?? "brennhollow", difficulty: "regular", waveTarget: 10, startWave: 1 };
const DEFAULT_LOADOUT: CoopLoadout = { operator: "ridge", primary: "m4a1", secondary: "m9" };

type Stage = "connecting" | "joining" | "lobby" | "game" | "failed";
type MatchStatus = { status: "lobby" | "playing"; roster?: RoomMeta["roster"]; matchId?: string };
type Failure = { text: string; code: string; world?: boolean };
type Hosted = { code: string; settings: RoomSettings; public?: boolean };

const rid = (n: number) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => (b % 36).toString(36)).join("");
const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const delay = (ms: number) => new Promise<void>((r) => window.setTimeout(r, ms));
const settingsOf = (r: RoomSettings): RoomSettings => ({ mapId: r.mapId, difficulty: r.difficulty, waveTarget: r.waveTarget, startWave: r.startWave, missionId: r.missionId });

function readHosted(): Hosted | null {
  try {
    const h = JSON.parse(window.sessionStorage.getItem(HOSTED_KEY) ?? "null") as Hosted | null;
    return h && typeof h.code === "string" && h.settings ? h : null;
  } catch {
    return null;
  }
}

function writeHosted(h: Hosted | null) {
  try {
    if (h) window.sessionStorage.setItem(HOSTED_KEY, JSON.stringify(h));
    else window.sessionStorage.removeItem(HOSTED_KEY);
  } catch {
    // Storage blocked: a reload just won't reclaim the room.
  }
}

const FAILURE_TEXT: Partial<Record<JoinVerdict, (code: string) => string>> = {
  "not-found": (c) => `Party ${c} wasn't found. Check the code with your leader.`,
  full: (c) => `Party ${c} is full (${PARTY.MAX} players).`,
  timeout: (c) => `The leader of ${c} didn't let you in. Try again.`,
  kicked: (c) => `You were removed from party ${c}.`,
  launched: (c) => `Party ${c} already deployed.`,
};

/**
 * Online party: create (host) or join a room by code, or matchmake into a
 * Main World squad. Every decision about who hosts, who's in and whether a
 * launch is genuine comes from presence through game/net/partyState, so all
 * peers agree. One transport lives for the whole visit (lobby → match →
 * lobby), so the party survives between matches, a host leaving, and reloads.
 */
export function CoopApp({
  userId,
  callsign,
  transport: kind,
  allowLocal = false,
  devParams,
  start,
  initialLoadout,
  initialRoom,
  onLeave,
  onParty,
  social,
}: {
  userId: string | null;
  callsign: string;
  transport: "supabase" | "local";
  /** Dev builds may opt into the loopback with ?transport=local even when Supabase is configured. */
  allowLocal?: boolean;
  /** DEV harness (/coop/dev): query-string overrides (autolaunch=N, autoready=1, lag/jitter/loss) instead of the URL. */
  devParams?: string;
  /** Create (host) or join this party right away. `world` matchmakes into a public Main World squad instead. */
  start: { code: string; host: boolean; world?: boolean };
  /** Seed the loadout / host room settings from the main lobby picks. */
  initialLoadout?: CoopLoadout;
  initialRoom?: Partial<RoomSettings>;
  /** Leaving the party returns to the main lobby. Without it, the party screen offers to rejoin. */
  onLeave?: (reason: string | null) => void;
  /** The party as it changes (null while not in one): for the URL and the friends panel. */
  onParty?: (party: PartyInfo | null) => void;
  /** Friends panel slot, passed through to the lobby. */
  social?: React.ReactNode;
}) {
  const [stage, setStage] = useState<Stage>("connecting");
  const [code, setCode] = useState(start.code);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [isHost, setIsHost] = useState(false);
  /** We hosted this room before a reload: take it back if nobody hosts. */
  const [formerHost, setFormerHost] = useState(false);
  const [peers, setPeers] = useState<PeerMeta[]>([]);
  const [dupes, setDupes] = useState<PeerMeta[]>([]);
  const [netStatus, setNetStatus] = useState<TransportStatus>("connecting");
  const [notice, setNotice] = useState<LobbyNotice | null>(null);
  const [loadout, setLoadout] = useState<CoopLoadout>(DEFAULT_LOADOUT);
  const [ready, setReady] = useState(false);
  const [settings, setSettings] = useState<RoomSettings>(() => ({
    ...DEFAULT_SETTINGS,
    ...initialRoom,
    // Solo-only maps (and missions) fall back to what a squad can play together.
    mapId: COOP_MAPS.some((m) => m.id === initialRoom?.mapId) ? initialRoom!.mapId! : DEFAULT_SETTINGS.mapId,
    missionId: coopMission(initialRoom?.missionId)?.id,
  }));
  const [matchStatus, setMatchStatus] = useState<MatchStatus>({ status: "lobby" });
  const [accepted, setAccepted] = useState<string[]>([]);
  const [kicked, setKicked] = useState<string[]>([]);
  const [handoff, setHandoff] = useState<string | null>(null);
  const [launch, setLaunch] = useState<CoopLaunch | null>(null);
  const [played, setPlayed] = useState<string[]>([]);
  const [identity, setIdentity] = useState<{ id: string; name: string } | null>(null);
  const [tab] = useState(() => rid(8));
  const [joinedAt, setJoinedAt] = useState(0);
  const [transport, setTransport] = useState<NetTransport | null>(null);
  const [directory, setDirectory] = useState<NetTransport | null>(null);
  const [useLocal, setUseLocal] = useState(kind === "local");
  /** Main World: this room is public (listed in the directory, launches on a countdown). */
  const [isPublic, setIsPublic] = useState(!!start.world);
  const [openedAt, setOpenedAt] = useState(0);
  const [now, setNow] = useState(0);
  /** Asked the host for a slot in its running match; admitted at the next wave break. */
  const [lateJoining, setLateJoining] = useState(false);

  const transportRef = useRef<NetTransport | null>(null);
  const directoryRef = useRef<NetTransport | null>(null);
  const codeRef = useRef(start.code);
  const joinStartRef = useRef(0);
  /** Last room the host published: a promoted peer carries its settings on. */
  const lastHostRoomRef = useRef<RoomMeta | null>(null);
  const hostGoneAtRef = useRef(0);
  const worldQueueRef = useRef<WorldListing[]>([]);
  const worldSkipRef = useRef(new Set<string>());
  const mergeCheckedRef = useRef("");
  const playerId = useRef<string | null>(null);
  const lateCancelRef = useRef<(() => void) | null>(null);

  const dev = useMemo(() => {
    const q = new URLSearchParams(devParams ?? "");
    return { harness: !!devParams, autoReady: q.get("autoready") === "1", launchAt: Number(q.get("autolaunch")) || 0 };
  }, [devParams]);
  /** The split-screen harness runs two players in one tab: they must not share per-tab storage. */
  const persist = !dev.harness;

  const selfId = () => {
    if (playerId.current) return playerId.current;
    if (userId) return (playerId.current = userId);
    let id = "";
    try {
      if (persist) id = window.sessionStorage.getItem(DEV_ID_KEY) ?? "";
    } catch {
      // Storage blocked: a fresh id.
    }
    if (!/^dev-[a-z0-9]{10}$/.test(id)) {
      id = `dev-${rid(10)}`;
      try {
        if (persist) window.sessionStorage.setItem(DEV_ID_KEY, id);
      } catch {
        // ignore
      }
    }
    return (playerId.current = id);
  };

  // ---- Presence payload -------------------------------------------------------
  const meta = useMemo<PeerMeta | null>(() => {
    if (!identity) return null;
    return {
      id: identity.id,
      name: identity.name,
      host: isHost,
      ready: isHost ? true : ready,
      operator: loadout.operator,
      primary: loadout.primary,
      secondary: loadout.secondary,
      look: loadout.look,
      public: isPublic || undefined,
      joinedAt,
      build: BUILD_ID,
      tab,
      handoff: handoff ?? undefined,
      room: isHost ? { ...settings, ...matchStatus, accepted, kicked: kicked.length ? kicked : undefined } : undefined,
    };
  }, [identity, isHost, ready, loadout, settings, matchStatus, joinedAt, isPublic, tab, handoff, accepted, kicked]);

  /** Everyone, with our own entry always current (presence echoes lag a beat). */
  const everyone = useMemo(() => (meta ? [meta, ...peers.filter((p) => p.id !== meta.id)] : peers), [meta, peers]);
  const hostMeta = currentHost(everyone);
  const roomSettings: RoomSettings = isHost ? settings : (hostMeta?.room ?? settings);
  const others = everyone.filter((p) => p.id !== identity?.id);

  useEffect(() => {
    if (meta && (stage === "joining" || stage === "lobby" || stage === "game")) transport?.track(meta);
  }, [meta, stage, transport]);

  useEffect(() => {
    try {
      window.localStorage.setItem(LOADOUT_KEY, JSON.stringify(loadout));
    } catch {
      // ignore
    }
  }, [loadout]);

  // ---- Transports ----------------------------------------------------------------
  const openTransport = async (roomCode: string, id: string): Promise<NetTransport> => {
    const q = new URLSearchParams(devParams ?? window.location.search);
    if (kind === "local" || (allowLocal && q.get("transport") === "local")) {
      const { LocalTransport } = await import("@/game/net/localTransport");
      return new LocalTransport(id, roomCode, { latencyMs: Number(q.get("lag")) || 0, jitterMs: Number(q.get("jitter")) || 0, loss: Number(q.get("loss")) || 0 });
    }
    // Loaded on demand: keeps supabase-js out of the lobby bundle.
    const { getBrowserClient } = await import("@/lib/supabase/client");
    const client = getBrowserClient();
    if (!client) throw new Error("Online play isn't configured on this deployment.");
    const { SupabaseTransport } = await import("@/game/net/supabaseTransport");
    return new SupabaseTransport(client, id, roomCode);
  };

  const closeRoomTransport = () => {
    const t = transportRef.current;
    transportRef.current = null;
    t?.close();
  };
  const closeDirectory = () => {
    const d = directoryRef.current;
    directoryRef.current = null;
    d?.close();
    setDirectory(null);
  };

  /** Back to a blank slate between rooms (all setters: safe from stale closures). */
  const cancelLateJoin = () => {
    lateCancelRef.current?.();
    lateCancelRef.current = null;
    setLateJoining(false);
  };

  const resetRoom = () => {
    cancelLateJoin();
    setTransport(null);
    setPeers([]);
    setDupes([]);
    setLaunch(null);
    setIsHost(false);
    setFormerHost(false);
    setReady(false);
    setMatchStatus({ status: "lobby" });
    setAccepted([]);
    setKicked([]);
    setHandoff(null);
    setNotice(null);
    setNetStatus("connecting");
    lastHostRoomRef.current = null;
    hostGoneAtRef.current = 0;
  };

  const fail = (text: string, roomCode: string, world = false) => {
    closeRoomTransport();
    closeDirectory();
    resetRoom();
    setFailure({ text, code: roomCode, world });
    setStage("failed");
  };

  const leaveRoom = (reason: string | null = null) => {
    closeRoomTransport();
    closeDirectory();
    resetRoom();
    setIsPublic(false);
    if (persist) writeHosted(null);
    if (onLeave) onLeave(reason);
    else {
      setFailure({ text: reason ?? "You left the party.", code: codeRef.current });
      setStage("failed");
    }
  };

  /** Take the host role, carrying the room's settings on (ours from before a reload, else the last host's). */
  const becomeHost = (list: readonly PeerMeta[]) => {
    const hosted = persist ? readHosted() : null;
    const prev = currentHost(list)?.room ?? lastHostRoomRef.current;
    const base = hosted?.code === codeRef.current ? hosted.settings : prev ? settingsOf(prev) : null;
    if (base) setSettings((s) => ({ ...s, ...base }));
    if (hosted?.code === codeRef.current && hosted.public) setIsPublic(true);
    setIsHost(true);
    setFormerHost(false);
    setReady(true);
    setMatchStatus({ status: "lobby" });
    setAccepted([]);
    setKicked(prev?.kicked ?? []);
    setHandoff(null);
    setNotice({ text: "You're the party leader now.", tone: "info" });
  };

  // ---- Connect --------------------------------------------------------------------
  const connect = async (roomCode: string, o: { host: boolean; publicRoom?: boolean; claim?: boolean }) => {
    closeRoomTransport();
    resetRoom();
    setFailure(null);
    setStage("connecting");
    setCode(roomCode);
    codeRef.current = roomCode;
    setIsPublic(!!o.publicRoom);
    const id = selfId();
    // Offline players share the guest name: tag them apart (stable per tab).
    const name = userId ? callsign : `${callsign}-${id.slice(4, 7).toUpperCase()}`;
    let t: NetTransport | null = null;
    try {
      t = await openTransport(roomCode, id);
      const tr = t;
      transportRef.current = tr;
      // Presence heartbeats repeat the same roster: only re-render on a real change
      // (a re-render here also re-renders the running match).
      tr.onPresence((list) => {
        if (transportRef.current !== tr) return;
        setPeers((cur) => (sameJson(cur, list) ? cur : [...list]));
        const d = tr.selfDuplicates();
        setDupes((cur) => (sameJson(cur, d) ? cur : [...d]));
      });
      tr.onStatus((s) => {
        if (transportRef.current === tr) setNetStatus(s);
      });
      tr.on("launch", (p) => {
        // Only the host presence agrees on may launch us (a spoofed launch is ignored).
        if (transportRef.current !== tr || !acceptLaunch(p, id, tr.peers())) return;
        setLaunch((cur) => cur ?? (p as CoopLaunch));
      });
      tr.on("party", (p) => {
        if (transportRef.current !== tr) return;
        const c = readControl(p, id, tr.peers());
        if (c === "kicked") leaveRoom(FAILURE_TEXT.kicked!(roomCode));
        else if (c === "lead") becomeHost(tr.peers());
      });
      await tr.connect();
      if (transportRef.current !== tr) return void tr.close(); // left or moved on while connecting
      const joined = Date.now();
      joinStartRef.current = performance.now();
      setJoinedAt(joined);
      setTransport(tr);
      setIdentity({ id, name });
      setIsHost(o.host);
      setFormerHost(!!o.claim);
      setOpenedAt(joined);
      setNetStatus(tr.status);
      // Private parties: joiners ready up themselves. Main World squads deploy on a timer.
      setReady(!o.host && (!!o.publicRoom || dev.autoReady));
      setStage(o.host ? "lobby" : "joining");
    } catch (e) {
      if (t && transportRef.current !== t) return; // superseded
      const msg = e instanceof Error ? e.message : "Couldn't connect.";
      fail(msg, roomCode, !!o.publicRoom);
    }
  };

  /** Reconnect to the current room; a host comes back as the former host. */
  const retry = (asHost = isHost || formerHost) => {
    const f = failure;
    if (f?.world) return void joinWorld();
    const c = f?.code || code;
    if (!c) return void joinWorld();
    void connect(c, { host: false, publicRoom: isPublic, claim: asHost || (persist && readHosted()?.code === c) });
  };

  // ---- Main World: find an open public squad, or open one ---------------------------
  const openWorldSquad = async () => {
    // Main World squads: endless waves on a random map keeps the world varied.
    setSettings((s) => ({ ...s, missionId: undefined, difficulty: "regular", waveTarget: 0, startWave: 1, mapId: COOP_MAPS[Math.floor(Math.random() * COOP_MAPS.length)]?.id ?? s.mapId }));
    await connect(makeRoomCode(), { host: true, publicRoom: true });
  };

  const joinWorld = async () => {
    closeRoomTransport();
    closeDirectory();
    resetRoom();
    setFailure(null);
    setStage("connecting");
    setIsPublic(true);
    setCode("");
    codeRef.current = "";
    const id = selfId();
    try {
      const dir = await openTransport(WORLD_CHANNEL, id);
      directoryRef.current = dir;
      // Listen before joining: the directory usually answers with its first sync.
      const synced = firstSync(dir, WORLD_SCAN_MS * 3);
      await dir.connect();
      await Promise.race([synced, delay(WORLD_SCAN_MS)]);
      if (directoryRef.current !== dir) return; // left while scanning
      const ranked = rankWorldRooms(readListings(dir, id), PARTY.MAX, Date.now(), worldSkipRef.current);
      if (ranked.length) {
        // Joiners don't advertise anything: drop the directory.
        closeDirectory();
        worldQueueRef.current = ranked.slice(1);
        await connect(ranked[0].code, { host: false, publicRoom: true });
      } else {
        setDirectory(dir);
        await openWorldSquad();
      }
    } catch (e) {
      fail(e instanceof Error ? e.message : "Couldn't reach the Main World.", "", true);
    }
  };

  /** The squad we tried launched or filled while we joined: try the next listing, else open one. */
  const worldFallThrough = (failed: string) => {
    worldSkipRef.current.add(failed);
    const next = worldQueueRef.current.shift();
    if (next) void connect(next.code, { host: false, publicRoom: true });
    else void joinWorld();
  };

  // ---- Start ------------------------------------------------------------------------
  const startedRef = useRef(false);
  useEffect(() => {
    // Restore the loadout after mount (no window during SSR).
    let saved = DEFAULT_LOADOUT;
    try {
      const raw = window.localStorage.getItem(LOADOUT_KEY);
      if (initialLoadout) saved = initialLoadout;
      else if (raw) saved = { ...DEFAULT_LOADOUT, ...(JSON.parse(raw) as Partial<CoopLoadout>) };
      // Old saves may name retired weapons (vk7, marrow9…): map them onto the current library.
      saved = { ...saved, primary: resolveWeaponId(saved.primary, "primary", DEFAULT_LOADOUT.primary), secondary: resolveWeaponId(saved.secondary, "secondary", DEFAULT_LOADOUT.secondary) };
    } catch {
      // Storage blocked: defaults.
    }
    const params = new URLSearchParams(devParams ?? window.location.search);
    const local = kind === "local" || (allowLocal && params.get("transport") === "local");
    queueMicrotask(() => {
      setLoadout(saved);
      setUseLocal(local);
    });
    if (startedRef.current) return;
    startedRef.current = true;
    queueMicrotask(() => {
      if (start.world) void joinWorld();
      else void connect(start.code, { host: start.host, claim: !start.host && persist && readHosted()?.code === start.code });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mount-time seed and start
  }, []);

  useEffect(
    () => () => {
      lateCancelRef.current?.();
      transportRef.current?.close();
      transportRef.current = null;
      directoryRef.current?.close();
      directoryRef.current = null;
    },
    [],
  );

  // ---- Joining: wait for the host to let us in ------------------------------------------
  const onJoinTick = useEffectEvent(() => {
    const t = transportRef.current;
    if (!t || !identity) return;
    const list = t.peers();
    const v = joinVerdict({ selfId: identity.id, peers: list, elapsedMs: performance.now() - joinStartRef.current, publicRoom: isPublic, formerHost });
    if (v === "waiting") return;
    if (v === "joined" || v === "version") {
      const h = currentHost(list);
      // A reload into a Main World squad (?room=) is a squad member again: deploy on its timer.
      if (h?.public) {
        setIsPublic(true);
        setReady(true);
      }
      lastHostRoomRef.current = h?.room ?? null;
      // Someone else leads now: we're an ordinary member, elected like everyone else.
      setFormerHost(false);
      setStage("lobby");
    } else if (v === "claim") {
      becomeHost(list);
      setStage("lobby");
    } else if (isPublic) worldFallThrough(code);
    else fail(FAILURE_TEXT[v]?.(code) ?? `Couldn't join ${code}.`, code);
  });
  useEffect(() => {
    if (stage !== "joining") return;
    const t = window.setInterval(onJoinTick, 250);
    return () => window.clearInterval(t);
  }, [stage]);
  // Presence changes answer sooner than the next tick.
  useEffect(() => {
    if (stage === "joining") onJoinTick();
  }, [stage, peers]);

  // ---- Host bookkeeping: accepted roster, two-host races, handoff ------------------------
  const hold = useMemo(() => (matchStatus.status === "playing" ? matchStatus.roster?.map((r) => r.id) : undefined), [matchStatus]);
  useEffect(() => {
    if (!isHost || !identity || (stage !== "lobby" && stage !== "game")) return;
    const next = nextAccepted({ hostId: identity.id, peers: everyone, prev: accepted, kicked, hold });
    if (!sameJson(next, accepted)) queueMicrotask(() => setAccepted(next));
  }, [isHost, identity, stage, everyone, accepted, kicked, hold]);

  useEffect(() => {
    if (!isHost || !identity || stage !== "lobby" || !shouldStepDown(identity.id, everyone)) return;
    // Two hosts (a race or a reclaim): presence picks one, the other becomes a member.
    const winner = currentHost(everyone);
    queueMicrotask(() => {
      setIsHost(false);
      setReady(false);
      if (winner && winner.id !== handoff) setNotice({ text: `${winner.name} is leading the party.`, tone: "info" });
    });
  }, [isHost, identity, stage, everyone, handoff]);

  useEffect(() => {
    if (!handoff) return;
    const h = currentHost(everyone);
    // Handed over (or the heir left): stop naming a successor.
    if ((h && h.id === handoff && !isHost) || !everyone.some((p) => p.id === handoff)) queueMicrotask(() => setHandoff(null));
  }, [handoff, everyone, isHost]);

  // Short-lived info ("You're the party leader now.") fades on its own.
  useEffect(() => {
    if (notice?.tone !== "info") return;
    const t = window.setTimeout(() => setNotice(null), 6000);
    return () => window.clearTimeout(t);
  }, [notice]);

  // ---- Members: the host may leave; the party elects a new one --------------------------
  const onHostCheck = useEffectEvent(() => {
    const t = transportRef.current;
    if (!t || !identity || isHost || stage !== "lobby") return;
    const list = t.peers();
    const h = currentHost(list);
    if (h) {
      hostGoneAtRef.current = 0;
      lastHostRoomRef.current = h.room ?? lastHostRoomRef.current;
    } else if (!hostGoneAtRef.current) hostGoneAtRef.current = performance.now();
    const gone = hostGoneAtRef.current ? performance.now() - hostGoneAtRef.current : 0;
    if (shouldClaimHost({ selfId: identity.id, peers: list, hostGoneMs: gone, formerHost })) becomeHost(list);
  });
  useEffect(() => {
    if (stage !== "lobby" || isHost) return;
    const t = window.setInterval(onHostCheck, 500);
    return () => window.clearInterval(t);
  }, [stage, isHost]);
  useEffect(() => {
    if (stage === "lobby" && !isHost) onHostCheck();
  }, [stage, isHost, peers]);

  // Removed by the host (presence carries it too, in case the broadcast was missed).
  const kickedMe = !isHost && !!identity && !!hostMeta?.room?.kicked?.includes(identity.id);
  const onKicked = useEffectEvent(() => leaveRoom(FAILURE_TEXT.kicked!(code)));
  useEffect(() => {
    if (kickedMe && stage === "lobby") queueMicrotask(onKicked);
  }, [kickedMe, stage]);

  // Two tabs on one account: the newer tab steps aside and says why. Debounced,
  // because a reloaded tab's old connection can linger in presence for a moment.
  const yieldTab = !!identity && dupes.length > 0 && duplicateTabVerdict({ joinedAt, tab }, dupes) === "yield";
  const onDuplicate = useEffectEvent(() => fail("You're already in this party in another tab. Close it, or retry here once it's gone.", code, isPublic && !isHost));
  useEffect(() => {
    if (!yieldTab || stage === "failed") return;
    const t = window.setTimeout(onDuplicate, 4000);
    return () => window.clearTimeout(t);
  }, [yieldTab, stage]);

  // Leave presence as the page goes away, so a reload doesn't meet its own ghost.
  useEffect(() => {
    const bye = () => {
      transportRef.current?.close();
      directoryRef.current?.close();
    };
    window.addEventListener("pagehide", bye);
    return () => window.removeEventListener("pagehide", bye);
  }, []);

  // ---- Clients: launch / rejoin from the host's presence ----------------------------
  const hostRoom = hostMeta && !isHost ? hostMeta.room : undefined;
  const rejoinable = !isHost && hostRoom?.status === "playing" && !!hostRoom.matchId && !!hostRoom.roster?.some((r) => r.id === identity?.id);
  useEffect(() => {
    if (stage !== "lobby" || isHost || !hostMeta) return;
    const room = hostMeta.room;
    let next: CoopLaunch | null = launch;
    // A reload mid-match lands here: the host still lists us, so jump back in.
    if (!next && rejoinable && room?.matchId && !played.includes(room.matchId)) {
      next = { matchId: room.matchId, roster: room.roster!, settings: room, hostId: hostMeta.id };
    }
    if (!next || played.includes(next.matchId)) return;
    const l = next;
    queueMicrotask(() => {
      setPlayed((p) => [...p, l.matchId]);
      setLaunch(l);
      setStage("game");
    });
  }, [stage, isHost, hostMeta, launch, played, rejoinable]);

  // ---- Host: launch -----------------------------------------------------------------
  const startInfo = identity ? startState(identity.id, everyone, accepted) : { canStart: false, waiting: 0, players: 1 };
  const startMatch = () => {
    const t = transportRef.current;
    if (!t || !identity || !meta) return;
    // Only players the host let in: an overflow joiner was already told the room is full.
    const roster = rosterEntries(launchRoster(identity.id, everyone, accepted));
    const l: CoopLaunch = { matchId: rid(8), roster, settings, hostId: identity.id };
    setMatchStatus({ status: "playing", roster, matchId: l.matchId });
    t.send("launch", l);
    setPlayed((p) => [...p, l.matchId]);
    setLaunch(l);
    setStage("game");
  };

  const autoLaunch = dev.launchAt > 0 && isHost && played.length === 0 && stage === "lobby" && matchStatus.status === "lobby" && startInfo.players >= dev.launchAt && startInfo.canStart;
  const onAutoLaunch = useEffectEvent(startMatch);
  useEffect(() => {
    if (!autoLaunch) return;
    const t = window.setTimeout(onAutoLaunch, 500);
    return () => window.clearTimeout(t);
  }, [autoLaunch]);

  useEffect(() => {
    if (dev.autoReady && stage === "lobby" && !isHost && !ready) queueMicrotask(() => setReady(true));
  }, [dev.autoReady, stage, isHost, ready]);

  // ---- Main World host: stay listed, merge into an older squad, launch on a countdown ----
  useEffect(() => {
    if (!directory || !isHost || !isPublic || !identity || !code) return;
    directory.track(listingMeta({ id: identity.id, code, players: startInfo.players, status: matchStatus.status, openedAt }));
  }, [directory, isHost, isPublic, identity, code, startInfo.players, matchStatus.status, openedAt]);

  // A public host back from a reload lists its squad again.
  const onRelist = useEffectEvent(async () => {
    if (directoryRef.current || !identity) return;
    try {
      const dir = await openTransport(WORLD_CHANNEL, identity.id);
      directoryRef.current = dir;
      await dir.connect();
      if (directoryRef.current === dir) setDirectory(dir);
    } catch {
      directoryRef.current = null;
    }
  });
  useEffect(() => {
    if (isHost && isPublic && stage === "lobby" && !directory) queueMicrotask(() => void onRelist());
  }, [isHost, isPublic, stage, directory]);

  const onMergeCheck = useEffectEvent(() => {
    mergeCheckedRef.current = code;
    if (!directory || !identity || startInfo.players > 1) return;
    const target = worldMergeTarget(readListings(directory, identity.id), { code, openedAt, players: startInfo.players }, PARTY.MAX);
    if (!target) return;
    closeDirectory();
    if (persist) writeHosted(null);
    worldQueueRef.current = [];
    void connect(target.code, { host: false, publicRoom: true });
  });
  useEffect(() => {
    if (!directory || !isHost || !isPublic || stage !== "lobby" || matchStatus.status !== "lobby" || mergeCheckedRef.current === code) return;
    const t = window.setTimeout(onMergeCheck, WORLD_RECHECK_MS);
    return () => window.clearTimeout(t);
  }, [directory, isHost, isPublic, stage, matchStatus.status, code]);

  const worldCountdown = isHost && isPublic && stage === "lobby" && matchStatus.status === "lobby";
  useEffect(() => {
    if (!worldCountdown) return;
    const tick = () => setNow(Date.now());
    const first = window.setTimeout(tick, 0);
    const t = window.setInterval(tick, 250);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(t);
    };
  }, [worldCountdown]);
  const launchIn = Math.max(0, openedAt + WORLD_COUNTDOWN_MS - now);
  const worldGo = worldCountdown && now > 0 && (launchIn === 0 || startInfo.players >= PARTY.MAX);
  const onWorldGo = useEffectEvent(startMatch);
  useEffect(() => {
    if (worldGo) queueMicrotask(onWorldGo);
  }, [worldGo]);

  // ---- Tell the page: URL ?room= and the friends panel ------------------------------------
  const inParty = (stage === "lobby" || stage === "game") && !!code;
  const players = isHost ? startInfo.players : (hostMeta?.room?.accepted?.length ?? everyone.length);
  const inMatch = stage === "game";
  const party = useMemo<PartyInfo | null>(() => (inParty ? { code, players, max: PARTY.MAX, isHost, public: isPublic, inMatch } : null), [inParty, code, players, isHost, isPublic, inMatch]);
  useEffect(() => {
    onParty?.(party);
  }, [party, onParty]);

  // A host remembers its room for this tab, so a reload takes it back.
  useEffect(() => {
    if (!persist || !inParty) return;
    if (isHost) writeHosted({ code, settings, public: isPublic });
    else if (readHosted()?.code === code && stage === "lobby") writeHosted(null);
  }, [persist, inParty, isHost, code, settings, isPublic, stage]);

  // ---- Host tools ------------------------------------------------------------------------
  const control = (msg: Omit<PartyControl, "from">) => {
    if (!identity) return;
    transportRef.current?.send("party", { ...msg, from: identity.id } satisfies PartyControl);
  };
  const kick = (id: string) => {
    setKicked((k) => (k.includes(id) ? k : [...k, id]));
    control({ t: "kick", id });
  };
  const makeLeader = (id: string) => {
    // Name the heir in presence first; it takes over on the broadcast (or from presence if that's lost).
    setHandoff(id);
    control({ t: "lead", id });
  };

  const backToLobby = () => {
    setLaunch(null);
    setReady(!isHost && (isPublic || dev.autoReady));
    if (isHost) setMatchStatus({ status: "lobby" });
    // A public squad reopens for new players with a fresh countdown.
    setOpenedAt(Date.now());
    setStage("lobby");
  };

  // ---- Join a match in progress ------------------------------------------------------------
  const lateState = !isHost && identity && hostRoom ? matchJoinState(hostRoom, identity.id, everyone) : "none";
  const joinMatch = () => {
    const t = transportRef.current;
    if (!t || !hostMeta) return;
    cancelLateJoin();
    setLateJoining(true);
    lateCancelRef.current = requestLateJoin(t, hostMeta, (l) => {
      lateCancelRef.current = null;
      setLateJoining(false);
      setPlayed((p) => [...p, l.matchId]);
      setLaunch(l);
      setStage("game");
    });
  };
  // The match ended (or the host changed) before we got in: stop asking.
  const lateStale = lateJoining && lateState !== "open";
  const onLateStale = useEffectEvent(cancelLateJoin);
  useEffect(() => {
    if (lateStale) queueMicrotask(onLateStale);
  }, [lateStale]);

  /** Host: late join changed the roster, so presence republishes it (rejoins and joiners read it). */
  const onRosterChange = (roster: NonNullable<RoomMeta["roster"]>) => {
    if (isHost && launch) setMatchStatus({ status: "playing", roster, matchId: launch.matchId });
  };
  /** Client: the host left mid-match. Back to the party lobby, where the election picks a new leader. */
  const onHostGone = (reason: NetEndReason) => {
    setNotice({ text: NET_END_TEXT[reason], tone: "warn" });
    window.setTimeout(backToLobby, 3000);
  };

  const rejoin = () => {
    if (!hostMeta?.room?.matchId || !hostMeta.room.roster) return;
    const room = hostMeta.room;
    setLaunch({ matchId: room.matchId!, roster: room.roster!, settings: room, hostId: hostMeta.id });
    setStage("game");
  };

  // ---------------------------------------------------------------------------
  if (stage === "game" && launch && transport) {
    return (
      <CoopGame
        key={launch.matchId}
        launch={launch}
        transport={transport}
        loadout={loadout}
        callsign={identity?.name ?? callsign}
        onExit={backToLobby}
        onRosterChange={onRosterChange}
        onHostGone={onHostGone}
      />
    );
  }

  const shareUrl = typeof window !== "undefined" && code ? `${window.location.origin}/play/iron-horizon?room=${code}${useLocal ? "&transport=local" : ""}` : "";
  const mode: PlayMode = coopMission(roomSettings.missionId)
    ? { kind: "mission", missionId: roomSettings.missionId!, difficulty: roomSettings.difficulty, squad: 0 }
    : { kind: "survival", map: roomSettings.mapId, difficulty: roomSettings.difficulty, waveTarget: roomSettings.waveTarget, squad: 0 };
  const shared = {
    callsign: identity?.name ?? callsign,
    look: loadout.look ?? defaultCharacter(loadout.operator).look,
    roleLine: OPERATORS[loadout.operator]?.role ?? loadout.operator,
    maxPlayers: PARTY.MAX,
    modeContext: "party" as const,
    loadout: { primary: loadout.primary, secondary: loadout.secondary },
    onLoadout: (p: Partial<Pick<CoopLoadout, "primary" | "secondary">>) => setLoadout((l) => ({ ...l, ...p })),
    social,
  };

  // Connecting / joining / failed: the same lobby screen, waiting or explaining.
  if (stage !== "lobby" || !identity) {
    const failed = stage === "failed" && failure;
    const label = failed ? "Party" : isPublic ? "Main World" : stage === "joining" ? "Joining" : "Party code";
    const waiting = isPublic && !code ? "Finding a squad…" : start.host && stage === "connecting" && code === start.code ? "Creating party…" : `Joining ${code}…`;
    return (
      <LobbyView
        {...shared}
        members={[]}
        party={failed ? null : { label, code: isPublic ? null : code || null, onLeave: () => leaveRoom() }}
        invite={
          failed
            ? {
                unavailable: null,
                initialCode: failure.code || undefined,
                onCreate: () => void connect(makeRoomCode(), { host: true }),
                onJoin: (c) => void connect(c, { host: false, claim: persist && readHosted()?.code === c }),
              }
            : null
        }
        mode={mode}
        modeLockedReason="Set by the party leader."
        primary={
          failed
            ? onLeave
              ? { label: "Lobby", muted: true, onClick: () => leaveRoom() }
              : { label: "Retry", onClick: () => retry(false) }
            : { label: stage === "joining" ? "Joining…" : "Connecting…", disabled: true, onClick: () => {} }
        }
        status={failed ? null : waiting}
        notice={
          failed
            ? {
                text: failure.text,
                tone: "error",
                actions: failure.world
                  ? [{ label: "Retry", onClick: () => retry(false) }]
                  : failure.code
                    ? [
                        { label: "Retry", onClick: () => retry(false) },
                        { label: "Edit code", invite: true },
                      ]
                    : [{ label: "Enter a code", invite: true }],
              }
            : null
        }
      />
    );
  }

  // ---- Lobby ---------------------------------------------------------------------------
  const inProgress = matchStatus.status === "playing" || hostRoom?.status === "playing";
  const versionMismatch = !isHost && !!hostMeta && hostMeta.build !== BUILD_ID;
  // Let in once but dropped from the host's list (e.g. a long disconnect while the room filled).
  const notAdmitted = !isHost && !versionMismatch && !!hostMeta?.room?.accepted && !hostMeta.room.accepted.includes(identity.id);
  const { inParty: inSquad, pending, mismatched } = partyMembers(everyone, hostMeta);
  const full = (hostMeta?.room?.accepted?.length ?? 0) >= PARTY.MAX;
  const leaderTools = isHost && !isPublic;
  const members: LobbyMember[] = [
    ...inSquad
      .filter((p) => p.id !== identity.id)
      .sort((a, b) => Number(b.id === hostMeta?.id) - Number(a.id === hostMeta?.id))
      .map((p) => ({
        id: p.id,
        name: p.name,
        role: OPERATORS[p.operator]?.role ?? p.operator,
        host: p.id === hostMeta?.id,
        ready: p.ready,
        actions: leaderTools
          ? [
              { label: "Make leader", onClick: () => makeLeader(p.id) },
              { label: "Kick", onClick: () => kick(p.id) },
            ]
          : undefined,
      })),
    ...pending.filter((p) => p.id !== identity.id).map((p) => ({ id: p.id, name: p.name, role: OPERATORS[p.operator]?.role ?? p.operator, badge: full ? "No room" : "Joining…" })),
    ...mismatched.filter((p) => p.id !== identity.id).map((p) => ({ id: p.id, name: p.name, role: OPERATORS[p.operator]?.role ?? p.operator, badge: "Other version" })),
  ];
  const waiting = startInfo.waiting;

  const primary: LobbyPrimary = isHost
    ? isPublic
      ? { label: "Deploy now", onClick: startMatch }
      : { label: "Start", disabled: !startInfo.canStart || inProgress, onClick: startMatch }
    : versionMismatch || notAdmitted
      ? { label: "Ready", disabled: true, onClick: () => {} }
      : rejoinable
        ? { label: "Rejoin", onClick: rejoin }
        : lateJoining
          ? { label: "Joining…", disabled: true, onClick: () => {} }
          : lateState === "open"
            ? { label: "Join match", onClick: joinMatch }
            : ready
          ? { label: "Not ready", muted: true, onClick: () => setReady(false) }
          : { label: "Ready", onClick: () => setReady(true) };

  const status = !hostMeta
    ? "The leader left. Picking a new one…"
    : lateJoining
      ? "Joining at the next wave…"
      : !isHost && lateState === "open"
        ? "A match is in progress. Join it now."
        : !isHost && lateState === "full"
          ? "The match is full. You can join the next one."
    : isPublic
      ? inProgress
        ? "Match in progress."
        : isHost
          ? `Deploying in ${Math.ceil(launchIn / 1000)}s. Players from the world can drop in until then.`
          : "Deploying when the squad fills or the timer runs out."
      : isHost
        ? waiting
          ? `Waiting for ${waiting} to ready up`
          : others.length
            ? "Everyone's ready."
            : "Invite friends with the code, or start now."
        : versionMismatch
          ? "You can't ready up on a different game version."
          : notAdmitted
            ? "The party is full. You'll get the next free slot."
          : ready
              ? "Waiting for the leader to start."
              : "Ready up when you're set.";

  const lobbyNotice: LobbyNotice | null =
    netStatus === "reconnecting"
      ? { text: "Reconnecting…", tone: "warn" }
      : netStatus === "error" || netStatus === "closed"
        ? { text: "Connection lost", tone: "error", actions: [{ label: "Retry", onClick: () => retry() }] }
        : versionMismatch
          ? { text: "Different game version: refresh to update", tone: "warn", actions: [{ label: "Refresh", onClick: () => window.location.reload() }] }
          : notice;

  return (
    <LobbyView
      {...shared}
      members={members}
      party={{ label: isPublic ? "Main World" : "Party code", code: isPublic ? null : code, inviteUrl: isPublic ? undefined : shareUrl, onLeave: () => leaveRoom() }}
      mode={mode}
      modeLockedReason={isPublic ? "Main World squads play endless Survival on a random map." : !isHost ? "The party leader picks the mode." : null}
      onModeChange={
        isHost && !isPublic
          ? (m) =>
              setSettings((s) =>
                m.kind === "mission"
                  ? { ...s, missionId: m.missionId, difficulty: m.difficulty }
                  : m.kind === "survival"
                    ? { ...s, missionId: undefined, mapId: m.map, difficulty: m.difficulty, waveTarget: m.waveTarget }
                    : s,
              )
          : undefined
      }
      primary={primary}
      status={status}
      notice={lobbyNotice}
    />
  );
}
