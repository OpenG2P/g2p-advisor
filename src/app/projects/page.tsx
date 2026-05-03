import { currentUser } from "@/lib/auth";
import { Header } from "@/components/Header";
import { ProjectSidebar } from "@/components/ProjectSidebar";

export const dynamic = "force-dynamic";

export default async function ProjectsIndexPage(): Promise<JSX.Element> {
  const user = await currentUser();
  return (
    <div className="flex h-screen flex-col">
      <Header userName={user.name ?? user.email} />
      <main className="flex flex-1 overflow-hidden">
        <ProjectSidebar />
        <section className="flex flex-1 items-center justify-center bg-brand-grey-light">
          <div className="max-w-md text-center">
            <h1 className="font-slab text-2xl font-semibold text-brand-black">
              Project mode
            </h1>
            <p className="mt-3 text-sm text-brand-black/70">
              Select a project from the left, or create a new one with the{" "}
              <span className="rounded bg-white px-1.5 py-0.5 font-mono text-xs">+</span>{" "}
              button to begin a phased implementation walkthrough — starting with Phase 1
              (Requirements Analysis).
            </p>
          </div>
        </section>
      </main>
    </div>
  );
}
