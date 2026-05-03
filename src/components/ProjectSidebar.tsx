"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import type { ProjectDTO } from "@/lib/types";
import { Plus } from "lucide-react";

export function ProjectSidebar({ activeId }: { activeId?: string }): JSX.Element {
  const router = useRouter();
  const [projects, setProjects] = useState<ProjectDTO[]>([]);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");

  useEffect(() => {
    void fetch("/api/projects")
      .then((r) => r.json())
      .then((data: { projects: ProjectDTO[] }) => setProjects(data.projects));
  }, []);

  async function createProject(): Promise<void> {
    const name = newName.trim();
    if (!name) return;
    const res = await fetch("/api/projects", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
    const data = (await res.json()) as { project: ProjectDTO };
    setProjects((prev) => [data.project, ...prev]);
    setCreating(false);
    setNewName("");
    router.push(`/projects/${data.project.id}`);
  }

  return (
    <aside className="flex h-full w-72 flex-col border-r border-brand-grey bg-white">
      <div className="flex items-center justify-between border-b border-brand-grey px-4 py-3">
        <h2 className="font-slab text-sm font-semibold uppercase tracking-wide text-brand-black/70">
          Projects
        </h2>
        <button
          onClick={() => setCreating((c) => !c)}
          className="rounded p-1 text-brand-black/70 hover:bg-brand-grey-light"
          aria-label="New project"
        >
          <Plus size={16} />
        </button>
      </div>

      {creating ? (
        <div className="border-b border-brand-grey p-3">
          <input
            type="text"
            placeholder="Project name…"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void createProject();
              if (e.key === "Escape") {
                setCreating(false);
                setNewName("");
              }
            }}
            autoFocus
            className="w-full rounded border border-brand-grey px-2 py-1 text-sm focus:border-brand-yellow focus:outline-none"
          />
          <div className="mt-2 flex gap-2">
            <button
              onClick={() => void createProject()}
              className="rounded bg-brand-yellow px-2 py-1 text-xs font-medium text-brand-black hover:brightness-95"
            >
              Create
            </button>
            <button
              onClick={() => {
                setCreating(false);
                setNewName("");
              }}
              className="rounded border border-brand-grey px-2 py-1 text-xs"
            >
              Cancel
            </button>
          </div>
        </div>
      ) : null}

      <div className="flex-1 overflow-y-auto">
        {projects.length === 0 ? (
          <p className="p-4 text-sm text-brand-black/50">
            No projects yet. Click + to create one.
          </p>
        ) : (
          <ul>
            {projects.map((p) => (
              <li key={p.id}>
                <Link
                  href={`/projects/${p.id}`}
                  className={`block border-b border-brand-grey-light px-4 py-3 text-sm hover:bg-brand-grey-light ${
                    activeId === p.id ? "bg-brand-yellow/20" : ""
                  }`}
                >
                  <div className="font-medium">{p.name}</div>
                  <div className="text-xs text-brand-black/60">
                    Phase {p.current_phase} · {p.status}
                  </div>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </div>
    </aside>
  );
}
