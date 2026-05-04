/**
 * Upload a requirements document for a project. The server extracts text,
 * runs the LLM extraction, applies any captured Discovery answers, and
 * returns a summary that the UI shows as an assistant message.
 *
 * Request: multipart/form-data with a single `file` field.
 * Response: JSON { summary, capturedCount, captured }.
 */

import { NextResponse } from "next/server";
import { currentUser } from "@/lib/auth";
import { getProject } from "@/lib/services/projects";
import { extractRequirementsFromDoc } from "@/lib/services/docExtract";
import { appendProjectMessage } from "@/lib/services/messages";

const MAX_BYTES = 10 * 1024 * 1024; // 10 MB

export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const user = await currentUser();
  const { id } = await params;

  const project = await getProject(user.id, id);
  if (!project) return NextResponse.json({ error: "not found" }, { status: 404 });
  if (project.current_phase !== 1) {
    return NextResponse.json(
      { error: "doc upload is only supported in Phase 1 right now" },
      { status: 400 },
    );
  }

  let formData: FormData;
  try {
    formData = await req.formData();
  } catch (e) {
    return NextResponse.json({ error: `failed to parse multipart: ${(e as Error).message}` }, { status: 400 });
  }
  const file = formData.get("file");
  if (!(file instanceof File)) {
    return NextResponse.json({ error: "no file uploaded (form field 'file' missing)" }, { status: 400 });
  }
  if (file.size > MAX_BYTES) {
    return NextResponse.json(
      { error: `file too large (${file.size} bytes, max ${MAX_BYTES})` },
      { status: 413 },
    );
  }

  const arrayBuffer = await file.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);

  // Persist a user-side "uploaded X" message so the conversation history
  // shows what happened. (This does not persist the file content.)
  await appendProjectMessage(
    project.id,
    "user",
    `_Uploaded requirements document:_ \`${file.name}\` (${(file.size / 1024).toFixed(1)} KB)`,
  );

  let result;
  try {
    result = await extractRequirementsFromDoc({
      userId: user.id,
      projectId: project.id,
      projectName: project.name,
      workingCase: project.working_case,
      fileName: file.name,
      fileMime: file.type,
      fileBuffer: buffer,
    });
  } catch (e) {
    const msg = (e as Error).message;
    await appendProjectMessage(project.id, "assistant", `**Document extraction failed:** ${msg}`);
    return NextResponse.json({ error: msg }, { status: 500 });
  }

  // Persist the assistant summary so it appears on history reload.
  await appendProjectMessage(project.id, "assistant", result.summary);

  return NextResponse.json(result);
}
