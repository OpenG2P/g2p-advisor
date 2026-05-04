import Link from "next/link";
import { Logo } from "./Logo";
import { ModeToggle } from "./ModeToggle";

export function Header({ userName }: { userName: string }): JSX.Element {
  return (
    <header className="sticky top-0 z-10 flex items-center justify-between border-b border-brand-black bg-brand-black px-6 py-2 shadow-sm">
      <Link href="/" className="flex items-center gap-3 leading-tight">
        <Logo size={36} variant="dark" />
        <span className="font-slab text-2xl font-semibold tracking-tight text-white">
          G2P Advisor
        </span>
      </Link>
      <div className="flex items-center gap-6">
        <ModeToggle />
        <span className="text-sm text-white/70">{userName}</span>
      </div>
    </header>
  );
}
