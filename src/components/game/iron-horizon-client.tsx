"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { preloadable, whenIdle } from "@/components/preloadable";
import type { GameEngine } from "@/game/core/Engine";
import type { EngineEvent, MatchSummary } from "@/game/core/GameMode";
import type { SurvivalGameMode } from "@/game/survival/SurvivalGameMode";
import type { LoadTracker } from "@/game/ui/LoadProgress";
import { detectQuality } from "@/game/config";
import { mobileDefaultQuality } from "@/game/mobile/device";
import { loadSettings, sanitizeSettings, saveSettings, type GameSettings } from "@/game/ui/Settings";
import { saveMatch } from "@/app/play/[gameId]/actions";
import { matchReport } from "@/game/core/matchReport";
import { resolveWeaponId } from "@/game/weapons/weapons";
import { DEFAULT_CHOICE, Lobby, type LobbyChoice, type PartyActions } from "./lobby";
import type { LobbyNotice } from "./lobby-view";
import { PartyProvider, type PartyContextValue, type PartyInfo } from "@/components/coop/party-context";
import { useFriendsService } from "@/components/social/use-friends";
import { FriendsButton } from "@/components/social/friends-button";
import { InviteToast } from "@/components/social/invite-toast";
import { myPresence, type MyParty } from "@/game/net/friends";
import { BUILD_ID } from "@/game/net/partyState";
import { makeRoomCode, normalizeRoomCode } from "@/game/net/transport";
import { loadCharacter, type Character } from "@/game/character";
import { OPERATORS } from "@/game/survival/config";
import { LoadingScreen } from "./loading-screen";
import { useGamepadNav, useInputDevice } from "./gamepad";
import { getMission } from "@/game/missions/campaign";
import { MAIN_MAP_ID, mapInfo } from "@/game/world/maps/catalog";

// Screens the lobby doesn't show are split out of the /play bundle and fetched
// on demand (co-op pulls in the realtime client). Each is warmed before it can
// be needed (idle time in the lobby, party sheet, match start) so it renders
// on its first frame instead of suspending (see components/preloadable).
const CoopApp = preloadable(() => import("@/components/coop/coop-app").then((m) => m.CoopApp));
const MissionScreen = preloadable(() => import("@/components/missions/mission-screen").then((m) => m.MissionScreen));
const MissionDebrief = preloadable(() => import("@/components/missions/mission-debrief").then((m) => m.MissionDebrief));
const ShopOverlay = preloadable(() => import("./shop-overlay").then((m) => m.ShopOverlay));
const MatchSummaryView = preloadable(() => import("./match-summary").then((m) => m.MatchSummaryView));
const PauseMenu = preloadable(() => import("./pause-menu").then((m) => m.PauseMenu));
const preloadMatchOverlays = () => {
  ShopOverlay.preload();
  MatchSummaryView.preload();
  PauseMenu.preload();
  MissionDebrief.preload();
};

const LOBBY_KEY = "tgf.iron-horizon.lobby";

function loadLobby(): LobbyChoice {
  try {
    const raw = window.localStorage.getItem(LOBBY_KEY);
    if (!raw) return DEFAULT_CHOICE;
    const c = { ...DEFAULT_CHOICE, ...(JSON.parse(raw) as Partial<LobbyChoice>) };
    // Old saves may name retired weapons (vk7, marrow9…): map them onto the current library.
    return { ...c, primary: resolveWeaponId(c.primary, "primary", DEFAULT_CHOICE.primary), secondary: resolveWeaponId(c.secondary, "secondary", DEFAULT_CHOICE.secondary) };
  } catch {
    return DEFAULT_CHOICE;
  }
}

function saveLobby(value: LobbyChoice) {
  try {
    window.localStorage.setItem(LOBBY_KEY, JSON.stringify(value));
  } catch {
    // Storage blocked (private mode etc.) — picks just won't persist.
  }
}

/**
 * Iron Horizon host: lobby → match. The engine (and Three.js) is imported
 * lazily so it never ships with the rest of the site.
 */
export function IronHorizonClient({
  callsign,
  userId = null,
  partyTransport = null,
  social,
}: {
  callsign: string;
  /** Account id for online parties (null for the offline guest). */
  userId?: string | null;
  /** How parties connect; null = parties unavailable (guest on a live deployment). */
  partyTransport?: "supabase" | "local" | null;
  /**
   * Overrides the built-in Friends button beside the party controls (lobby and
   * party screen). Anything here can read the party through useParty().
   */
  social?: React.ReactNode;
}) {
  const [choice, setChoice] = useState<LobbyChoice | null>(null);
  const [character, setCharacter] = useState<Character | null>(null);
  const [inGame, setInGame] = useState(false);
  const [run, setRun] = useState(0);
  const [party, setParty] = useState<{ code: string; host: boolean; world?: boolean; key: number } | null>(null);
  const [partyNotice, setPartyNotice] = useState<LobbyNotice | null>(null);
  /** The live party (from CoopApp), for the friends panel and the URL. */
  const [partyInfo, setPartyInfo] = useState<PartyInfo | null>(null);
  const myParty: MyParty | null = party && partyInfo ? { code: partyInfo.code, players: partyInfo.players, max: partyInfo.max } : null;
  // Mounted for the whole visit (matches included) so friends keep seeing where you are.
  const friends = useFriendsService({
    userId,
    callsign,
    partyTransport,
    status: myPresence({ party: myParty, inMatch: inGame || !!partyInfo?.inMatch, build: BUILD_ID }),
  });
  // Missions screen. Entry hooks: the lobby's "Missions" button and /play/iron-horizon?mission=<id>.
  const [missions, setMissions] = useState(false);

  useEffect(() => {
    // Restore the last lobby picks after mount (localStorage isn't available during SSR).
    const saved = loadLobby();
    // The saved character decides class + look; a class change resets the loadout to that class's kit.
    const ch = loadCharacter();
    const op = OPERATORS[ch.operator];
    const restored: LobbyChoice = {
      ...(saved.operator === ch.operator ? { ...saved, look: ch.look } : { ...saved, operator: ch.operator, primary: op.primary, secondary: op.secondary, look: ch.look }),
      mission: undefined,
    };
    const params = new URLSearchParams(window.location.search);
    // Invite links (?room=CODE) drop you straight into that party.
    const room = normalizeRoomCode(params.get("room") ?? "");
    // Mission links (?mission=<id>) open that mission's briefing screen.
    const mission = getMission(params.get("mission") ?? "")?.id;
    queueMicrotask(() => {
      setCharacter(ch);
      setChoice(room ? { ...restored, mode: "survival" } : mission ? { ...restored, mission } : restored);
      if (room && partyTransport) setParty({ code: room, host: false, key: Date.now() });
      else if (room)
        // No parties for a guest here: keep the invite through sign-in.
        setPartyNotice({
          text: `Sign in to join party ${room}`,
          tone: "info",
          actions: [{ label: "Sign in", href: `/login?next=${encodeURIComponent(`${window.location.pathname}?room=${room}`)}` }],
        });
      else if (mission) setMissions(true);
    });
  }, [partyTransport]);

  // Warm the screens the lobby links to (missions; co-op when parties are on).
  useEffect(
    () =>
      whenIdle(() => {
        MissionScreen.preload();
        if (partyTransport) CoopApp.preload();
      }, 6000),
    [partyTransport],
  );

  const enterParty = useCallback((code: string, host: boolean, c: LobbyChoice, world = false) => {
    saveLobby(c);
    setChoice(c);
    setPartyNotice(null);
    setParty({ code, host, world, key: Date.now() });
  }, []);

  const leaveParty = useCallback((reason: string | null) => {
    setParty(null);
    setPartyInfo(null);
    setPartyNotice(reason ? { text: reason, tone: "error" } : null);
    // Drop ?room= so a reload doesn't rejoin a party you just left.
    if (window.location.search.includes("room=")) window.history.replaceState(null, "", window.location.pathname);
  }, []);

  // In a party, the URL carries ?room=CODE (host included): a reload rejoins, and the host takes the room back.
  const onParty = useCallback((p: PartyInfo | null) => {
    setPartyInfo((cur) => (cur && p && cur.code === p.code && cur.players === p.players && cur.isHost === p.isHost && cur.public === p.public && cur.inMatch === p.inMatch ? cur : p));
    if (!p) return;
    const q = new URLSearchParams(window.location.search);
    if (q.get("room") === p.code) return;
    q.set("room", p.code);
    q.delete("mission");
    window.history.replaceState(null, "", `${window.location.pathname}?${q}`);
  }, []);

  const unavailable = partyTransport ? null : "Sign in with an account to play online.";
  const joinParty = (code: string) => {
    const c = normalizeRoomCode(code);
    if (!c || !choice || !partyTransport || (party && partyInfo?.code === c)) return;
    setInGame(false);
    setMissions(false);
    enterParty(c, false, { ...choice, mode: "survival", mission: undefined });
  };
  const socialSlot = social ?? (
    <FriendsButton service={friends} onJoin={joinParty} myParty={myParty} signInHref={`/login?next=${encodeURIComponent("/play/iron-horizon")}`} />
  );
  const partyCtx: PartyContextValue = {
    party: party ? partyInfo : null,
    unavailable,
    joinParty,
    createParty: () => {
      if (!party && choice && partyTransport) enterParty(makeRoomCode(), true, { ...choice, mode: "survival" });
    },
  };

  const screen = (): React.ReactNode => {
    if (!choice || !character) return <div data-covers-backdrop className="fixed inset-0 bg-black" aria-busy="true" />;

    if (party && partyTransport) {
      return (
        <CoopApp
          key={party.key}
          userId={partyTransport === "local" ? null : userId}
          callsign={callsign}
          transport={partyTransport}
          start={{ code: party.code, host: party.host, world: party.world }}
          initialLoadout={{ operator: choice.operator, primary: choice.primary, secondary: choice.secondary, look: choice.look }}
          initialRoom={{ difficulty: choice.difficulty, waveTarget: choice.waveTarget, startWave: choice.startWave, missionId: choice.mission, mapId: choice.map }}
          onLeave={leaveParty}
          onParty={onParty}
          social={socialSlot}
        />
      );
    }

    const partyActions: PartyActions = {
      unavailable,
      onWorld: (c) => enterParty("", false, c, true),
      onCreate: (c) => enterParty(makeRoomCode(), true, c),
      onJoin: (code, c) => enterParty(code, false, c),
    };

    const launch = (c: LobbyChoice) => {
      saveLobby({ ...c, mission: undefined });
      setChoice(c);
      setRun((r) => r + 1);
      setInGame(true);
    };

    if (!inGame && missions) {
      return (
        <MissionScreen
          callsign={callsign}
          initial={choice}
          partyUnavailable={partyActions.unavailable}
          onDeploy={launch}
          onHostCoop={(c) => enterParty(makeRoomCode(), true, c)}
          onBack={() => {
            setMissions(false);
            setChoice((c) => (c ? { ...c, mission: undefined } : c));
            if (window.location.search.includes("mission=")) window.history.replaceState(null, "", window.location.pathname);
          }}
        />
      );
    }

    if (!inGame) {
      return (
        <Lobby
          callsign={callsign}
          character={character}
          initial={choice}
          party={partyActions}
          notice={partyNotice}
          social={socialSlot}
          onChange={saveLobby}
          onBriefing={(c, id) => {
            saveLobby(c);
            setChoice({ ...c, mission: id });
            setMissions(true);
          }}
          onDeploy={launch}
        />
      );
    }

    const mission = choice.mission ? getMission(choice.mission) : undefined;
    return (
      <GameView
        key={run}
        callsign={callsign}
        choice={choice}
        onAgain={() => setRun((r) => r + 1)}
        onLobby={() => setInGame(false)}
        extras={
          mission
            ? {
                briefing: mission.briefing,
                notes: mission.notes,
                title: mission.title,
                renderSummary: (s, saved, onAgain, onLobby) => <MissionDebrief s={s} saved={saved} callsign={callsign} mode="solo" squad={1} onAgain={onAgain} onLobby={onLobby} />,
              }
            : undefined
        }
      />
    );
  };

  return (
    <PartyProvider value={partyCtx}>
      {screen()}
      <InviteToast service={friends} onJoin={joinParty} currentCode={party ? partyInfo?.code : null} hidden={inGame || !!partyInfo?.inMatch} />
    </PartyProvider>
  );
}

const MIN_LOADING_MS = 1300;
const MAX_LOADING_MS = 20000;

/** Mission runs pass a summary renderer and briefing (see components/missions). */
export type GameViewExtras = { briefing?: string; notes?: string[]; title?: string; renderSummary?: (s: MatchSummary, saved: string, onAgain: () => void, onLobby: () => void) => React.ReactNode };

export function GameView({ callsign, choice, onAgain, onLobby, extras }: { callsign: string; choice: LobbyChoice; onAgain: () => void; onLobby: () => void; extras?: GameViewExtras }) {
  const hostRef = useRef<HTMLDivElement>(null);
  const loadRef = useRef<HTMLDivElement>(null);
  const engineRef = useRef<GameEngine | null>(null);
  const [ready, setReady] = useState(false);
  const [progress, setProgress] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [deployed, setDeployed] = useState(false);
  const [loadGone, setLoadGone] = useState(false);
  const [locked, setLocked] = useState(false);
  const [lockError, setLockError] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [settings, setSettings] = useState<GameSettings | null>(null);
  // The catalog name up front, so the loading screen never flashes another map's title.
  const [mapName, setMapName] = useState(choice.mode === "survival" ? (mapInfo(choice.map)?.name ?? mapInfo(MAIN_MAP_ID)!.name) : "Kestrel Yard");
  const [shopOpen, setShopOpen] = useState(false);
  const [mapOpen, setMapOpen] = useState(false);
  const [summary, setSummary] = useState<MatchSummary | null>(null);
  const [saved, setSaved] = useState("");
  const [survivalMode, setSurvivalMode] = useState<SurvivalGameMode | null>(null);
  const dev = useInputDevice();
  const survival = choice.mode === "survival";
  const objective = extras?.briefing
    ? extras.briefing
    : survival
    ? `${(mapInfo(choice.map) ?? mapInfo(MAIN_MAP_ID))?.objective ?? "Hold the line against escalating waves."} Armories and ammo crates open between waves; squadmates revive you if you go down.`
    : `Operator ${callsign}. Zero your weapons on pop-up targets (they reset after 2.5 s) and steel plates out to 70 m.`;

  const onEvent = useCallback((e: EngineEvent) => {
    if (e.type === "shop") setShopOpen(e.open);
    if (e.type === "map") {
      setMapOpen(e.open);
      // Closing the full-screen map is a click / key press: re-capture the pointer right away.
      if (!e.open) engineRef.current?.lock(e.via);
    }
    if (e.type === "end") {
      setSummary(e.summary);
      setShopOpen(false);
      setMapOpen(false);
      const s = e.summary;
      saveMatch(matchReport(s))
        .then((r) => setSaved(r.ok ? "Match saved to your career stats." : r.error === "offline" ? "Offline mode — stats not saved." : `Stats not saved: ${r.error}`))
        .catch(() => setSaved("Stats not saved (network error)."));
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    let engine: GameEngine | null = null;
    let tracker: LoadTracker | null = null;
    let raf = 0;
    let shown = 0;
    let engineAt = 0;
    const t0 = performance.now();
    const initial = loadSettings(mobileDefaultQuality() ?? detectQuality());

    // Progress: module download (estimated) → real asset loads through the
    // three.js loading manager → done. Timed fallback when nothing loads
    // (everything cached) and a hard cap so a stuck request never blocks play.
    const tick = () => {
      raf = requestAnimationFrame(tick);
      const now = performance.now();
      let target: number;
      let finished = false;
      if (!engineAt || !tracker) target = 0.3 * (1 - Math.exp(-(now - t0) / 1400));
      else {
        const s = tracker.snapshot();
        const since = now - engineAt;
        let frac: number;
        if (s.started && s.total > 0) {
          frac = s.loaded / s.total;
          finished = s.loaded >= s.total && s.idleMs > 350;
        } else {
          frac = Math.min(1, Math.max(0, (since - 250) / 800));
          finished = since > 1100;
        }
        if (since > MAX_LOADING_MS) finished = true;
        target = finished && now - t0 > MIN_LOADING_MS ? 1 : 0.32 + 0.6 * frac;
      }
      // Once everything has loaded, close the last stretch quickly: Deploy shouldn't wait on the bar.
      shown = Math.max(shown, shown + (target - shown) * (target === 1 ? 0.32 : 0.16));
      if (target === 1 && shown > 0.995) shown = 1;
      setProgress((p) => (Math.abs(p - shown) >= 0.004 || shown === 1 ? shown : p));
      if (shown === 1) {
        cancelAnimationFrame(raf);
        tracker?.dispose();
        tracker = null;
        setLoaded(true);
      }
    };
    raf = requestAnimationFrame(tick);

    Promise.all([
      import("@/game/core/Engine"),
      import("@/game/ui/LoadProgress"),
      import("@/game/render/rendererChoice").then((m) => m.loadWebGpuPipeline()),
    ])
      .then(([{ GameEngine }, { trackAssetLoading }, webgpu]) => {
        if (cancelled || !hostRef.current) return;
        tracker = trackAssetLoading();
        engine = new GameEngine(hostRef.current, {
          webgpu,
          callsign,
          settings: initial,
          onSettingsChange: (next) => setSettings(next),
          mode: choice.mission ? "mission" : choice.mode,
          mapId: choice.map,
          mission: choice.mission ? { missionId: choice.mission, operator: choice.operator, primary: choice.primary, secondary: choice.secondary, difficulty: choice.difficulty, squad: choice.squad } : undefined,
          loadout: [choice.primary, choice.secondary],
          survival: {
            operator: choice.operator,
            primary: choice.primary,
            secondary: choice.secondary,
            look: choice.look,
            difficulty: choice.difficulty,
            waveTarget: choice.waveTarget,
            squad: choice.squad,
            startWave: choice.startWave,
          },
          onLockChange: (engaged) => {
            setLocked(engaged);
            if (engaged) {
              setDeployed(true);
              setLockError(false);
            }
          },
          onLockError: () => setLockError(true),
          onEvent,
        });
        engineAt = performance.now();
        engine.start();
        preloadMatchOverlays();
        engineRef.current = engine;
        setSettings(engine.settings ? { ...engine.settings } : initial);
        setMapName(engine.mapName);
        setSurvivalMode(engine.survival);
        if (process.env.NODE_ENV !== "production") (window as unknown as { __tgf?: GameEngine }).__tgf = engine;
        setReady(true);
      })
      .catch((e: unknown) => {
        console.error(e);
        const msg = e instanceof Error ? e.message : String(e);
        cancelAnimationFrame(raf);
        setError(
          /webgl|context/i.test(msg)
            ? "Couldn't start 3D graphics. Enable hardware acceleration or try a recent Chrome, Edge or Firefox."
            : `Failed to start the game: ${msg}`,
        );
      });

    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
      tracker?.dispose();
      engine?.dispose();
      engineRef.current = null;
    };
  }, [callsign, choice, onEvent]);

  const update = useCallback(
    (patch: Partial<GameSettings>) => {
      if (!settings) return;
      // Side effects stay out of the state updater (StrictMode runs updaters twice).
      const next = sanitizeSettings({ ...settings, ...patch });
      engineRef.current?.applySettings(patch);
      saveSettings(next);
      setSettings(next);
    },
    [settings],
  );

  const resume = useCallback((via?: "pad") => engineRef.current?.lock(via), []);

  const fullscreen = async () => {
    try {
      await document.documentElement.requestFullscreen();
      // Keyboard lock (Chrome) stops Ctrl+W & co. from leaving the game.
      const kb = (navigator as unknown as { keyboard?: { lock?: (keys?: string[]) => Promise<void> } }).keyboard;
      await kb?.lock?.(["KeyW", "KeyA", "KeyS", "KeyD", "ControlLeft", "Escape", "Tab"]).catch(() => {});
    } catch {
      // Fullscreen refused; nothing else to do.
    }
    engineRef.current?.lock();
  };

  const resumeFromShop = (ready: boolean, via?: "pad") => {
    const s = survivalMode;
    if (!s) return;
    if (ready) s.readyUp();
    else s.closeShop();
    setShopOpen(false);
    engineRef.current?.lock(via);
  };

  const canDeploy = ready && loaded && !deployed && !error;
  useGamepadNav(loadRef, { onStart: () => resume("pad") }, canDeploy);

  const showPause = deployed && !locked && !shopOpen && !mapOpen && !summary;

  return (
    <div data-covers-backdrop className="fixed inset-0 bg-black">
      <div ref={hostRef} className="absolute inset-0" />

      {!loadGone && (
        <div ref={loadRef}>
          <LoadingScreen
            mapName={extras?.title ?? mapName}
            modeLabel={choice.mission ? `Mission · ${mapName}` : survival ? "Survival" : "Training"}
            objective={objective}
            notes={extras?.notes}
            progress={progress}
            ready={canDeploy}
            leaving={deployed}
            dev={dev}
            error={error}
            notice={lockError && !deployed ? "The browser didn't capture the mouse — click again to deploy." : undefined}
            onDeploy={(e) => resume(e.nativeEvent.isTrusted ? undefined : "pad")}
            onGone={() => setLoadGone(true)}
          />
        </div>
      )}

      {shopOpen && survivalMode && <ShopOverlay mode={survivalMode} dev={dev} onResume={resumeFromShop} />}

      {summary && (extras?.renderSummary?.(summary, saved, onAgain, onLobby) ?? <MatchSummaryView s={summary} saved={saved} onAgain={onAgain} onLobby={onLobby} />)}

      {showPause && settings && (
        <PauseMenu
          survival={survival}
          mapName={mapName}
          objective={objective}
          settings={settings}
          onSettings={update}
          dev={dev}
          lockError={lockError}
          onResume={resume}
          onRespawn={survival ? undefined : () => engineRef.current?.respawn()}
          onLobby={onLobby}
          onFullscreen={fullscreen}
        />
      )}
    </div>
  );
}
