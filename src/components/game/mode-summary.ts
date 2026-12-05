import type { DifficultyId, WaveTarget } from "@/game/survival/config";
import { DIFFICULTY } from "@/game/survival/config";
import { getMission } from "@/game/missions/campaign";
import { mapInfo } from "@/game/world/maps/catalog";

/** What the lobby's Play button starts. */
export type PlayMode =
  | { kind: "survival"; map: string; difficulty: DifficultyId; waveTarget: WaveTarget; squad: number }
  | { kind: "mission"; missionId: string; difficulty: DifficultyId; squad: number }
  | { kind: "world" }
  | { kind: "range" };

/** Solo can play everything; a party plays Survival or a co-op mission together. */
export type ModeContext = "solo" | "party";

/** Short label for the mode card: "Survival", "Morro Azul · Veteran · 10 waves". */
export function describeMode(m: PlayMode): { title: string; detail: string } {
  switch (m.kind) {
    case "survival":
      return { title: "Survival", detail: `${mapInfo(m.map)?.name ?? m.map} · ${DIFFICULTY[m.difficulty].name} · ${m.waveTarget === 0 ? "Endless" : `${m.waveTarget} waves`}` };
    case "mission": {
      const def = getMission(m.missionId);
      return { title: def?.title ?? "Mission", detail: `Mission · ${DIFFICULTY[m.difficulty].name}${def ? ` · ${def.location}` : ""}` };
    }
    case "world":
      return { title: "Main World", detail: "Public survival squad · players online" };
    case "range":
      return { title: "Firing Range", detail: "Practice · targets out to 70 m" };
  }
}
