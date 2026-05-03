"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

/**
 * Hard toggle between Chat and Project modes. The LLM cannot switch modes
 * implicitly — only suggest a transition with explicit user click.
 */
export function ModeToggle(): JSX.Element {
  const path = usePathname() ?? "";
  const inProject = path.startsWith("/projects");
  const inChat = path.startsWith("/chat");

  const baseBtn =
    "px-4 py-1.5 text-sm font-medium rounded-md transition-colors border";
  const active = "bg-brand-yellow text-brand-black border-brand-yellow";
  const inactive = "text-brand-black border-transparent hover:border-brand-grey";

  return (
    <div className="inline-flex items-center gap-1 rounded-md bg-white p-1 shadow-sm">
      <Link href="/chat" className={`${baseBtn} ${inChat ? active : inactive}`}>
        Chat
      </Link>
      <Link href="/projects" className={`${baseBtn} ${inProject ? active : inactive}`}>
        Project
      </Link>
    </div>
  );
}
