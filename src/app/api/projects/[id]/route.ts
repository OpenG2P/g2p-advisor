import { NextResponse } from "next/server";
import { currentUser } from "@/lib/auth";
import { deleteProject, getProject } from "@/lib/services/projects";

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const user = await currentUser();
  const { id } = await params;
  const project = await getProject(user.id, id);
  if (!project) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json({ project });
}

export async function DELETE(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const user = await currentUser();
  const { id } = await params;
  await deleteProject(user.id, id);
  return new NextResponse(null, { status: 204 });
}
