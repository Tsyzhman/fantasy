"use client";

import Link from "next/link";
import { useState, type ReactNode } from "react";

/** @spec spec://common/PROP-002-editorial-sport-design#workspace-navigation */
export function IntentLink({ href, className, children }: {
  href: string;
  className: string;
  children: ReactNode;
}) {
  // A persistent header can survive a route change. Keep prefetch scoped to
  // the actual destination that received keyboard, mouse or touch input.
  const [target, setTarget] = useState<string | null>(null);
  const activate = () => setTarget(href);
  return (
    <Link
      href={href}
      className={className}
      prefetch={target === href ? null : false}
      onFocus={activate}
      onPointerEnter={activate}
      onTouchStart={activate}
    >
      {children}
    </Link>
  );
}
