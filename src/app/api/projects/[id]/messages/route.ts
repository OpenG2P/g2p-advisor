import { NextResponse } from "next/server";
import { currentUser } from "@/lib/auth";
import { listProjectMessages } from "@/lib/services/messages";
import { streamPhase1Turn } from "@/lib/services/phase1";
import { getProject } from "@/lib/services/projects";

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  await currentUser();
  const { id } = await params;
  const messages = await listProjectMessages(id);
  return NextResponse.json({ messages });
}

/**
 * Sends a user message and streams the assistant's response back as SSE.
 * Phase 1 (Requirements) uses streamPhase1Turn. Other phases will route to
 * their own walkthrough handlers as they're built.
 */
export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const user = await currentUser();
  const { id } = await params;
  const body = (await req.json()) as { content?: string };
  const content = (body.content ?? "").trim();

  const project = await getProject(user.id, id);
  if (!project) return NextResponse.json({ error: "not found" }, { status: 404 });

  // Route to the right phase handler. v0.1: only Phase 1 is interactive.
  if (project.current_phase !== 1) {
    return NextResponse.json(
      { error: `Phase ${project.current_phase} walkthrough is not implemented yet (v0.1 ships Phase 1 only).` },
      { status: 501 },
    );
  }

  // Kickoff: empty body + no prior messages → produce welcome.
  // Anything else with empty content → reject as invalid.
  const { listProjectMessages } = await import("@/lib/services/messages");
  const isKickoff = content === "" && (await listProjectMessages(id, 1)).length === 0;
  if (!content && !isKickoff) {
    return NextResponse.json({ error: "content is required" }, { status: 400 });
  }

  const stream = await streamPhase1Turn({
    userId: user.id,
    projectId: id,
    userMessage: content,
    kickoff: isKickoff,
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  });
}
