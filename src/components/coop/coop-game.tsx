"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { GameEngine } from "@/game/core/Engine";
import { loadSettings } from "@/game/ui/Settings";
import { useInputDevice } from "@/components/game/gamepad";
import type { EngineEvent, MatchSummary } from "@/game/core/GameMode";
import type { SurvivalGameMode } from "@/game/survival/SurvivalGameMode";
import type { CoopSurvivalNet } from "@/game/net/CoopSurvivalNet";
import type { NetTransport, RoomSettings, RosterEntry } from "@/game/net/transport";
import type { NetEndReason } from "@/game/net/lateJoin";
import type { OperatorId } from "@/game/survival/config";
import type { CharacterLook } from "@/game/character";
import type { WeaponId } from "@/game/weapons/weapons";
import { detectQuality } from "@/game/config";
import { mobileDefaultQuality } from "@/game/mobile/device";
import { buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { saveMatch } from "@/app/play/[gameId]/actions";
import { matchReport } from "@/game/core/matchReport";
import { ShopOverlay } from "@/components/game/shop-overlay";
import { MatchSummaryView } from "@/components/game/match-summary";
import { MissionDebrief } from "@/components/missions/mission-debrief";
import { coopMission } from "@/game/net/ids";

export type CoopLaunch = { matchId: string; roster: RosterEntry[]; settings: RoomSettings; hostId: string };
export type CoopLoadout = { operator: OperatorId; primary: WeaponId; secondary: WeaponId; look?: CharacterLook };

/**
 * One online co-op match: Survival, or a mission when the room has a
 * `missionId` (the host runs the script; objectives, checkpoints and
 * gunships replicate through CoopSurvivalNet). The engine + net layer load lazily.
 */
export function CoopGame({
  launch,
  transport,
  loadout,
  callsign,
  onExit,
  onRosterChange,
  onHostGone,
}: {
  launch: CoopLaunch;
  transport: NetTransport;
  loadout: CoopLoadout;
  callsign: string;
  onExit: () => void;
  /** Late join changed the match roster (the host republishes it in presence). */
  onRosterChange?: (roster: RosterEntry[]) => void;
  /** Client: the host left or went silent; the party lobby takes over. */
  onHostGone?: (reason: NetEndReason) => void;
}) {
  // The net is built once per match: it calls the latest handlers through this ref.
  const handlers = useRef({ onRosterChange, onHostGone });
  useEffect(() => {
    handlers.current = { onRosterChange, onHostGone };
  }, [onRosterChange, onHostGone]);
  const hostRef = useRef<HTMLDivElement>(null);
  const engineRef = useRef<GameEngine | null>(null);
  const [ready, setReady] = useState(false);
  const [locked, setLocked] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [shopOpen, setShopOpen] = useState(false);
  const [mapOpen, setMapOpen] = useState(false);
  const [summary, setSummary] = useState<MatchSummary | null>(null);
  const [saved, setSaved] = useState("");
  const [mode, setMode] = useState<SurvivalGameMode | null>(null);
  const isHost = launch.hostId === transport.selfId;
  const dev = useInputDevice();
  const mission = coopMission(launch.settings.missionId);

  const onEvent = useCallback((e: EngineEvent) => {
    if (e.type === "shop") setShopOpen(e.open);
    if (e.type === "map") {
      setMapOpen(e.open);
      if (!e.open) engineRef.current?.lock(e.via);
    }
    if (e.type === "end") {
      setSummary(e.summary);
      setShopOpen(false);
      setMapOpen(false);
      const s = e.summary;
      saveMatch(matchReport(s, s.mode === "mission" ? "mission-coop" : "survival-coop", Math.max(2, Math.min(4, launch.roster.length))))
        .then((r) => setSaved(r.ok ? "Match saved to your career stats." : r.error === "offline" ? "Offline mode — stats not saved." : `Stats not saved: ${r.error}`))
        .catch(() => setSaved("Stats not saved (network error)."));
    }
  }, [launch.roster.length]);

  useEffect(() => {
    let cancelled = false;
    let engine: GameEngine | null = null;
    Promise.all([
      import("@/game/core/Engine"),
      import("@/game/net/CoopSurvivalNet"),
      import("@/game/net/ids"),
      import("@/game/render/rendererChoice").then((m) => m.loadWebGpuPipeline()),
    ])
      .then(([{ GameEngine }, { CoopSurvivalNet }, { coopRoomMap, coopMission }, webgpu]) => {
        if (cancelled || !hostRef.current) return;
        const net: CoopSurvivalNet = new CoopSurvivalNet({
          transport,
          matchId: launch.matchId,
          hostId: launch.hostId,
          roster: launch.roster,
          settings: launch.settings,
          onRosterChange: (r) => handlers.current.onRosterChange?.(r),
          onHostGone: (reason) => handlers.current.onHostGone?.(reason),
        });
        const s = launch.settings;
        const m = coopMission(s.missionId);
        engine = new GameEngine(hostRef.current, {
          webgpu,
          callsign,
          settings: loadSettings(mobileDefaultQuality() ?? detectQuality()),
          mode: m ? "mission" : "survival",
          map: coopRoomMap(s.mapId, s.missionId),
          mission: m
            ? { missionId: m.id, operator: loadout.operator, primary: loadout.primary, secondary: loadout.secondary, difficulty: s.difficulty, squad: 0, coop: net }
            : undefined,
          loadout: [loadout.primary, loadout.secondary],
          survival: {
            operator: loadout.operator,
            primary: loadout.primary,
            secondary: loadout.secondary,
            look: loadout.look,
            difficulty: s.difficulty,
            waveTarget: s.waveTarget,
            squad: launch.roster.length - 1,
            startWave: s.startWave,
            net,
          },
          onLockChange: setLocked,
          onEvent,
        });
        engine.start();
        engineRef.current = engine;
        setMode(engine.survival);
        if (process.env.NODE_ENV !== "production") Object.assign(window, { __tgf: engine, __tgfNet: net, [isHost ? "__tgfHost" : "__tgfClient"]: { engine, net } });
        setReady(true);
      })
      .catch((e: unknown) => {
        console.error(e);
        setError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      cancelled = true;
      engine?.dispose();
      engineRef.current = null;
    };
  }, [launch, transport, loadout, callsign, onEvent, isHost]);

  const resumeFromShop = (r: boolean, via?: "pad") => {
    if (!mode) return;
    if (r) mode.readyUp();
    else mode.closeShop();
    setShopOpen(false);
    engineRef.current?.lock(via);
  };

  const showPause = !locked && !shopOpen && !mapOpen && !summary;
  const names = launch.roster.map((r) => r.name).join(" · ");

  return (
    <div data-covers-backdrop className="fixed inset-0 bg-black">
      <div ref={hostRef} className="absolute inset-0" />
      {shopOpen && mode && <ShopOverlay mode={mode} dev={dev} onResume={resumeFromShop} />}
      {summary &&
        (summary.mission ? (
          <MissionDebrief s={summary} saved={saved} callsign={callsign} mode="coop" squad={launch.roster.length} onLobby={onExit} lobbyLabel="Back to the party" />
        ) : (
          <MatchSummaryView s={summary} saved={saved} onAgain={onExit} onLobby={onExit} />
        ))}
      {showPause && (
        <div className="absolute inset-0 flex items-center justify-center bg-black/55 px-4 backdrop-blur-sm">
          <div className="w-full max-w-md rounded-xl border border-white/10 bg-neutral-950/90 p-6 text-neutral-100">
            <p className="font-mono text-[11px] tracking-[0.3em] text-white/80 uppercase">Iron Horizon · Online co-op</p>
            <h1 className="mt-1 text-2xl font-bold">{mission ? `${mission.title} · ${mission.codename}` : "Hold the outpost"}</h1>
            <p className="mt-1 text-sm text-neutral-400">{names}</p>
            <p className="mt-3 text-xs text-neutral-500">
              The match keeps running while this menu is open.{" "}
              {isHost ? "You are the host: if you leave, the match ends for everyone." : "Hold F next to a downed teammate to revive them."}
            </p>
            {error ? (
              <p className="mt-4 text-sm text-red-400">Failed to start the game: {error}</p>
            ) : (
              <button type="button" disabled={!ready} onClick={() => engineRef.current?.lock()} className={cn(buttonVariants({ size: "lg" }), "mt-5 h-11 w-full text-base")}>
                {ready ? "Click to deploy" : "Loading…"}
              </button>
            )}
            <button type="button" onClick={onExit} className={cn(buttonVariants({ variant: "outline" }), "mt-3 w-full")}>
              {isHost ? "End match and return to lobby" : "Leave match"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
