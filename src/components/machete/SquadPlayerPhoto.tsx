"use client";

// @spec spec://modules/machete/FEAT-003-squad-player-card#contracts
import { useState } from "react";
import { cn } from "@/lib/cn";

export function SquadPlayerPhoto({ player, large = false, contactSheet = false }: { player: { name: string; photoUrl?: string | null }; large?: boolean; contactSheet?: boolean }) {
  const [failed, setFailed] = useState(false);
  if (!player.photoUrl || failed) {
    return (
      <span aria-hidden="true" className={contactSheet ? "squad-contact-card__photo squad-contact-card__photo--fallback" : cn("flex shrink-0 items-center justify-center rounded-full bg-slate-200 font-black text-slate-500 ring-1 ring-white", large ? "h-12 w-12 text-sm" : "mx-auto mt-0.5 h-7 w-7 text-[9px]")}>
        {player.name.trim().slice(0, 1).toUpperCase()}
      </span>
    );
  }

  return (
    <img
      src={player.photoUrl}
      alt=""
      loading="lazy"
      decoding="async"
      draggable={false}
      onError={() => setFailed(true)}
      className={contactSheet ? "squad-contact-card__photo" : cn("shrink-0 rounded-full bg-slate-100 object-cover object-top ring-1 ring-white", large ? "h-12 w-12" : "mx-auto mt-0.5 h-7 w-7")}
    />
  );
}
