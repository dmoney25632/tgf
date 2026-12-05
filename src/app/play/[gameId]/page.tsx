import { Suspense } from "react";
import { notFound } from "next/navigation";
import { requireUser } from "@/lib/auth";
import { getGame } from "@/lib/games";
import { IronHorizonClient } from "@/components/game/iron-horizon-client";
import { GameErrorBoundary, WebGLContextGuard } from "@/components/game/game-shell";
import { normalizeRoomCode } from "@/game/net/transport";

export async function generateMetadata({ params }: PageProps<"/play/[gameId]">) {
  const { gameId } = await params;
  return { title: `${getGame(gameId)?.title ?? "Play"} · TGF` };
}

export default function PlayPage({ params, searchParams }: PageProps<"/play/[gameId]">) {
  return (
    <Suspense
      fallback={
        <div data-covers-backdrop className="fixed inset-0 flex items-center justify-center bg-black font-mono text-xs tracking-[0.3em] text-neutral-500 uppercase">
          Loading…
        </div>
      }
    >
      <PlayContent params={params} searchParams={searchParams} />
    </Suspense>
  );
}

async function PlayContent({ params, searchParams }: Pick<PageProps<"/play/[gameId]">, "params" | "searchParams">) {
  const { gameId } = await params;
  const game = getGame(gameId);
  if (!game || game.status === "coming-soon") notFound();

  // Signed-out invitees keep the invite through login / sign-up.
  const { room } = await searchParams;
  const code = typeof room === "string" ? normalizeRoomCode(room) : null;
  const user = await requireUser(code ? `/play/${gameId}?room=${code}` : `/play/${gameId}`);

  // Each playable game maps to its own client entry point.
  switch (game.id) {
    case "iron-horizon":
      return (
        <GameErrorBoundary>
          <WebGLContextGuard />
          <IronHorizonClient
            callsign={user.callsign}
            userId={user.offline ? null : user.id}
            // Offline dev runs parties over the tab-to-tab loopback; a guest on a live deployment can't party.
            partyTransport={user.offline ? (process.env.NODE_ENV !== "production" ? "local" : null) : "supabase"}
          />
        </GameErrorBoundary>
      );
    default:
      notFound();
  }
}
