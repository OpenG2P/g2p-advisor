import { redirect } from "next/navigation";

export default function HomePage(): never {
  // Default to Project mode — that's the primary value proposition.
  redirect("/projects");
}
