import Link from "next/link";
import { Logo } from "./Logo";
import { ModeToggle } from "./ModeToggle";

export function Header({ userName }: { userName: string }): JSX.Element {
  return (
    <header className="sticky top-0 z-10 flex items-center justify-between border-b border-brand-grey bg-white px-6 py-3 shadow-sm">
      <div className="flex items-center gap-4">
        <Link href="/" className="flex items-center gap-3">
          <Logo size={28} />
          <span className="font-slab text-lg font-semibold text-brand-black">
            G2P Advisor
          </span>
        </Link>
      </div>
      <div className="flex items-center gap-6">
        <ModeToggle />
        <span className="text-sm text-brand-black/70">{userName}</span>
      </div>
    </header>
  );
}
