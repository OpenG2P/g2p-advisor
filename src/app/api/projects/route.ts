import { NextResponse } from "next/server";
import { currentUser } from "@/lib/auth";
import { createProject, listProjects } from "@/lib/services/projects";

export async function GET(): Promise<Response> {
  const user = await currentUser();
  const projects = await listProjects(user.id);
  return NextResponse.json({ projects });
}

export async function POST(req: Request): Promise<Response> {
  const user = await currentUser();
  const body = (await req.json()) as { name?: string };
  const name = (body.name ?? "").trim();
  if (!name) {
    return NextResponse.json({ error: "name is required" }, { status: 400 });
  }
  const project = await createProject(user.id, name);
  return NextResponse.json({ project }, { status: 201 });
}
