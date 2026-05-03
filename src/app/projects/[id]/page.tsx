import { notFound } from "next/navigation";
import { currentUser } from "@/lib/auth";
import { getProject } from "@/lib/services/projects";
import { Header } from "@/components/Header";
import { ProjectSidebar } from "@/components/ProjectSidebar";
import { ProjectView } from "./ProjectView";

export const dynamic = "force-dynamic";

export default async function ProjectPage({
  params,
}: {
  params: Promise<{ id: string }>;
}): Promise<JSX.Element> {
  const { id } = await params;
  const user = await currentUser();
  const project = await getProject(user.id, id);
  if (!project) notFound();

  return (
    <div className="flex h-screen flex-col">
      <Header userName={user.name ?? user.email} />
      <main className="flex flex-1 overflow-hidden">
        <ProjectSidebar activeId={project.id} />
        <ProjectView project={project} />
      </main>
    </div>
  );
}
