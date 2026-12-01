"use client";

import { FileText } from "lucide-react";
import { getLucideIconComponent, LUCIDE_ICON_PREFIX } from "@/lib/pages/icons";

interface PageIconProps {
  icon?: string | null;
  className?: string;
  emojiClassName?: string;
  strokeWidth?: number;
}

/**
 * Renders a page's icon: monochrome Lucide icon when `lucide:<key>`, legacy emoji
 * text when non-empty, or the default `FileText` icon when unset.
 */
export function PageIcon({
  icon,
  className = "h-3.5 w-3.5 text-zinc-400 dark:text-zinc-500",
  emojiClassName = "text-[13px] leading-none",
  strokeWidth = 1.75,
}: PageIconProps) {
  const LucideComp = getLucideIconComponent(icon);
  if (LucideComp) {
    return <LucideComp className={className} strokeWidth={strokeWidth} aria-hidden />;
  }
  const clean = icon?.trim();
  if (clean && !clean.startsWith(LUCIDE_ICON_PREFIX)) {
    return (
      <span aria-hidden className={emojiClassName}>
        {clean}
      </span>
    );
  }
  return <FileText className={className} strokeWidth={strokeWidth} aria-hidden />;
}
