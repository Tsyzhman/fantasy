"use client";

// @spec spec://modules/machete/FEAT-003-squad-player-card#contracts
import Image from "next/image";
import { useState } from "react";
import { cn } from "@/lib/cn";

export function SquadPlayerPhoto({ player, large = false, contactSheet = false }: { player: { name: string; photoUrl?: string | null }; large?: boolean; contactSheet?: boolean }) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  if (!player.photoUrl || failedUrl === player.photoUrl) {
    return (
      <span aria-hidden="true" className={contactSheet ? "squad-contact-card__photo squad-contact-card__photo--fallback" : cn("flex shrink-0 items-center justify-center rounded-full bg-slate-200 font-black text-slate-500 ring-1 ring-white", large ? "h-12 w-12 text-sm" : "mx-auto mt-0.5 h-7 w-7 text-[9px]")}>
        {player.name.trim().slice(0, 1).toUpperCase()}
      </span>
    );
  }

  return (
    <Image unoptimized width={48} height={48}
      src={player.photoUrl}
      alt=""
      loading="lazy"
      decoding="async"
      draggable={false}
      onError={() => setFailedUrl(player.photoUrl ?? null)}
      className={contactSheet ? "squad-contact-card__photo" : cn("shrink-0 rounded-full bg-slate-100 object-cover object-top ring-1 ring-white", large ? "h-12 w-12" : "mx-auto mt-0.5 h-7 w-7")}
    />
  );
}
