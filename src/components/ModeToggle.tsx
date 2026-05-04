"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

/**
 * Hard toggle between Chat and Project modes. Brand-colour-coded:
 *   - Chat active   → orange (brand orange = informal/exploratory)
 *   - Project active → yellow (brand yellow = primary, structured workflow)
 *
 * The LLM cannot switch modes implicitly — only suggest a transition with
 * explicit user click.
 */
export function ModeToggle(): JSX.Element {
  const path = usePathname() ?? "";
  const inProject = path.startsWith("/projects");
  const inChat = path.startsWith("/chat");

  const baseBtn = "px-4 py-1.5 text-sm font-medium rounded-md transition-colors border";
  const inactive = "text-white/80 border-transparent hover:bg-white/10 hover:text-white";
  const chatActive = "bg-brand-orange text-white border-brand-orange";
  const projectActive = "bg-brand-yellow text-brand-black border-brand-yellow";

  return (
    <div className="inline-flex items-center gap-1 rounded-md bg-white/5 p-1">
      <Link href="/chat" className={`${baseBtn} ${inChat ? chatActive : inactive}`}>
        Chat
      </Link>
      <Link href="/projects" className={`${baseBtn} ${inProject ? projectActive : inactive}`}>
        Project
      </Link>
    </div>
  );
}
