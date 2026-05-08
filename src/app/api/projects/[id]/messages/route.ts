import { NextResponse } from "next/server";
import { currentUser } from "@/lib/auth";
import { listProjectMessages } from "@/lib/services/messages";
import { streamPhase1Turn } from "@/lib/services/phase1";
import { streamPhase2Turn } from "@/lib/services/phase2";
import { getProject } from "@/lib/services/projects";

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  await currentUser();
  const { id } = await params;
  // ?phase=N filters the thread to that phase's messages only. Without it,
  // returns every phase's messages (legacy callers).
  const url = new URL(req.url);
  const phaseParam = url.searchParams.get("phase");
  const phase = phaseParam !== null ? Number(phaseParam) : undefined;
  const messages = await listProjectMessages(
    id,
    phase !== undefined && Number.isFinite(phase) ? { phase } : {},
  );
  return NextResponse.json({ messages });
}

/**
 * Sends a user message and streams the assistant's response back as SSE.
 *
 * Body: `{ content?: string; phase?: 1 | 2; kickoff?: boolean }`
 *
 * Routes to streamPhase1Turn or streamPhase2Turn based on `phase` (default 1
 * for backward compat). The route does NOT gate by project.current_phase —
 * the implementer can revisit Phase 1 from Phase 2 and edit answers, or
 * jump back and forth between Phase 1 and Phase 2 chat as long as the phase
 * has been entered (current_phase >= phase).
 *
 * Phases 3-5 don't have walkthrough handlers yet; the route returns 501 if
 * asked.
 */
export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const user = await currentUser();
  const { id } = await params;
  const body = (await req.json()) as {
    content?: string;
    phase?: number;
    kickoff?: boolean;
  };
  const content = (body.content ?? "").trim();
  const phase = body.phase ?? 1;

  if (phase < 1 || phase > 5) {
    return NextResponse.json({ error: `invalid phase ${phase}` }, { status: 400 });
  }
  if (phase >= 3) {
    return NextResponse.json(
      { error: `Phase ${phase} walkthrough is not implemented yet (v0.x).` },
      { status: 501 },
    );
  }

  const project = await getProject(user.id, id);
  if (!project) return NextResponse.json({ error: "not found" }, { status: 404 });

  // Kickoff detection — auto-fires when the user opens a phase's chat with
  // no message AND no prior messages exist FOR THAT PHASE. Phase-scoped
  // since each phase has its own thread (phase column on project_messages).
  const explicitKickoff = body.kickoff === true;
  const phaseHistoryCount = (await listProjectMessages(id, { phase, limit: 1 })).length;
  const isKickoff = explicitKickoff || (content === "" && phaseHistoryCount === 0);
  if (!content && !isKickoff) {
    return NextResponse.json({ error: "content is required" }, { status: 400 });
  }

  const stream =
    phase === 2
      ? await streamPhase2Turn({
          userId: user.id,
          projectId: id,
          userMessage: content,
          kickoff: isKickoff,
        })
      : await streamPhase1Turn({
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
