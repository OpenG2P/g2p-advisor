/* eslint-disable @next/next/no-img-element */
import Link from "next/link";
import { ModeToggle } from "./ModeToggle";

export function Header({ userName }: { userName: string }): JSX.Element {
  return (
    <header className="sticky top-0 z-10 flex items-center justify-between border-b border-brand-black bg-brand-black px-6 py-2 shadow-sm">
      <Link href="/" className="flex items-center leading-tight">
        {/* Combined G2P Advisor wordmark + icon (dark-bg variant). The SVG already
            contains the "G2P Advisor" text — no separate text element needed. */}
        <img
          src="/logos/g2p-advisor-dark.svg"
          alt="G2P Advisor"
          style={{ height: 36, width: "auto" }}
        />
      </Link>
      <div className="flex items-center gap-6">
        <ModeToggle />
        <span className="text-sm text-white/70">{userName}</span>
      </div>
    </header>
  );
}
