// The browser's view of the server. Every request goes through the Vite dev
// proxy to the Express server, so these are same-origin paths.
//
// Auth is cookie-based: the server sets an httpOnly session cookie on
// login/signup, and the browser sends it automatically. JS never sees the
// token — we just pass `credentials: "include"` so the cookie rides along.

export interface User {
  id: string;
  email: string;
}

export interface ChatMessage {
  // Client-minted UUID. The user message's id is the request's idempotency
  // key; the assistant message's id is the bubble we stream tokens into and
  // the row the server persists the reply under.
  id: string;
  role: "user" | "assistant";
  content: string;
}

// One chat turn, as the server expects it. We send only the new user message
// plus the ids — the server reloads prior history from the DB itself, so we no
// longer ship the whole conversation each time.
export interface ChatRequest {
  conversationId: string;
  message: { id: string; content: string };
  assistantMessageId: string;
  // "agent" runs the tool-calling loop; omit / "chat" is the default always-RAG path.
  mode?: "chat" | "agent";
}

// A step the agent takes, surfaced live so the UI can show the model working.
export type ChatStep =
  | { kind: "call"; step: number; name: string; input: unknown }
  | { kind: "result"; step: number; isError?: boolean; preview: string };

// A conversation as shown in the sidebar.
export interface Conversation {
  id: string;
  title: string | null;
  created_at: string;
  updated_at: string;
}

// --- Auth ------------------------------------------------------------------

async function postAuth(
  path: string,
  email: string,
  password: string,
): Promise<User> {
  const res = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "include",
    body: JSON.stringify({ email, password }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error ?? `request failed (${res.status})`);
  }
  return data.user as User;
}

export function signup(email: string, password: string): Promise<User> {
  return postAuth("/auth/signup", email, password);
}
export function login(email: string, password: string): Promise<User> {
  return postAuth("/auth/login", email, password);
}

// Who is the current session for? null if the cookie is missing/expired.
export async function fetchMe(): Promise<User | null> {
  const res = await fetch("/auth/me", { credentials: "include" });
  if (!res.ok) return null;
  const data = await res.json();
  return data.user as User;
}

export async function logout(): Promise<void> {
  await fetch("/auth/logout", { method: "POST", credentials: "include" });
}

// --- Conversations ---------------------------------------------------------

// The user's conversations, newest first. Empty if they have none yet.
export async function listConversations(): Promise<Conversation[]> {
  const res = await fetch("/api/conversations", { credentials: "include" });
  if (!res.ok) return [];
  const data = await res.json();
  return data.conversations as Conversation[];
}

// One conversation's messages, in order. Returns [] for a conversation that is
// new (not yet persisted) — and the server returns 404 for one that isn't ours.
export async function loadConversation(id: string): Promise<ChatMessage[]> {
  const res = await fetch(`/api/conversations/${id}/messages`, {
    credentials: "include",
  });
  if (!res.ok) return [];
  const data = await res.json();
  return (data.messages as ChatMessage[]) ?? [];
}

// One conversation's metadata (id, title, …). null if missing / not ours. The
// title is generated asynchronously after the first turn, so the client polls
// this until `title` is set rather than relying on the chat stream to carry it.
export async function getConversation(id: string): Promise<Conversation | null> {
  const res = await fetch(`/api/conversations/${id}`, {
    credentials: "include",
  });
  if (!res.ok) return null;
  const data = await res.json();
  return (data.conversation as Conversation) ?? null;
}

// --- Chat streaming --------------------------------------------------------

// POST one turn and consume the Server-Sent Events reply. Because this is a
// POST (EventSource only does GET), we read the response body stream and parse
// the SSE framing ourselves — the mirror image of the server's parser: read
// bytes, buffer across reads, split on the blank line between events, pull out
// `event:` / `data:`. `onToken` fires for each text chunk.
export async function streamChat(
  request: ChatRequest,
  onToken: (text: string) => void,
  onStep?: (step: ChatStep) => void,
  signal?: AbortSignal,
): Promise<void> {
  const res = await fetch("/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "include",
    body: JSON.stringify(request),
    signal,
  });
  if (!res.ok || !res.body) {
    throw new Error(`chat request failed (${res.status})`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    const rawEvents = buffer.split("\n\n");
    buffer = rawEvents.pop() ?? ""; // keep the last, possibly-incomplete event

    for (const rawEvent of rawEvents) {
      let event = "message";
      let data = "";
      for (const line of rawEvent.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) data += line.slice(5).trim();
      }
      if (!data) continue;

      const payload = JSON.parse(data);
      if (event === "token") {
        // Guard on a string so stray empty tokens never append "undefined".
        if (typeof payload.text === "string") onToken(payload.text);
      } else if (event === "tool_call") {
        onStep?.({ kind: "call", step: payload.step, name: payload.name, input: payload.input });
      } else if (event === "tool_result") {
        onStep?.({ kind: "result", step: payload.step, isError: payload.isError, preview: payload.preview });
      } else if (event === "error") {
        throw new Error(payload.message ?? "stream error");
      }
      // event === "done" -> nothing to do; the loop ends when the stream closes.
    }
  }
}
