/**
 * Shared types between server and client. Keep this file dependency-free
 * so it can be imported from both sides.
 */

export interface UserDTO {
  id: string;
  email: string;
  name: string | null;
}

export interface ProjectDTO {
  id: string;
  user_id: string;
  name: string;
  current_phase: number;
  status: string;
  working_case: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export interface MessageDTO {
  id: number;
  role: "user" | "assistant" | "system";
  content: string;
  created_at: string;
}

/** Streaming SSE chunk emitted by the chat/walkthrough endpoints. */
export type StreamChunk =
  | { type: "delta"; text: string }
  | { type: "working_case_update"; key: string; value: unknown }
  | { type: "phase_complete"; phase: number }
  | { type: "done"; messageId?: number }
  | { type: "error"; message: string };
