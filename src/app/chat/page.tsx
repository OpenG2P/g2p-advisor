import { currentUser } from "@/lib/auth";
import { Header } from "@/components/Header";
import { ChatBox } from "@/components/ChatBox";

// Touches Postgres + mock auth on each render; can't be prerendered statically.
export const dynamic = "force-dynamic";

export default async function ChatPage(): Promise<JSX.Element> {
  const user = await currentUser();
  return (
    <div className="flex h-screen flex-col">
      <Header userName={user.name ?? user.email} />
      <main className="flex flex-1 overflow-hidden">
        <div className="flex flex-1 flex-col">
          <div className="border-b border-brand-grey bg-white px-6 py-3">
            <h1 className="font-slab text-lg font-semibold">Chat — general OpenG2P questions</h1>
            <p className="mt-1 text-sm text-brand-black/60">
              Grounded in the OpenG2P wiki. For implementation work, switch to{" "}
              <span className="font-medium">Project</span> mode.
            </p>
          </div>
          <div className="flex-1 overflow-hidden bg-brand-grey-light">
            <ChatBox endpoint="/api/chat" placeholder="Ask anything about OpenG2P…" accent="orange" feedbackMode="chat" clearable />
          </div>
        </div>
      </main>
    </div>
  );
}
