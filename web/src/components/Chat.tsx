import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  streamChat,
  submitToolResults,
  loadConversation,
  type ChatMessage,
  type ChatStep,
  type ClientToolCall,
  type StreamHandlers,
} from "../api";
import { runClientTool } from "../clientTools";

// A chat message plus any agent steps that produced it (agent mode only).
type UIMessage = ChatMessage & { steps?: ChatStep[] };

// Compact one-line renderings for the step chips.
function stepInput(input: unknown): string {
  try {
    const s = JSON.stringify(input);
    return s.length > 80 ? s.slice(0, 80) + "…" : s;
  } catch {
    return "";
  }
}
function firstLine(s: string): string {
  const line = s.split("\n").find((l) => l.trim()) ?? s;
  return line.length > 140 ? line.slice(0, 140) + "…" : line;
}

// The chat screen for ONE conversation. `conversationId` is owned by App (so the
// sidebar can switch conversations); App remounts this component via key when it
// changes, so local state resets cleanly. On mount we load the conversation's
// prior messages; `onTurnComplete` lets App refresh the sidebar after a turn
// (so a brand-new conversation's title appears and ordering updates).
export function Chat({
  conversationId,
  onTurnComplete,
}: {
  conversationId: string;
  onTurnComplete?: () => void;
}) {
  const [messages, setMessages] = useState<UIMessage[]>([]);
  const [input, setInput] = useState("");
  const [streaming, setStreaming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<"chat" | "agent">("chat");
  // A question the model asked via ask_user, waiting on the user's answer.
  const [ask, setAsk] = useState<{
    question: string;
    options: string[];
    resolve: (answer: string) => void;
  } | null>(null);
  const [askDraft, setAskDraft] = useState("");
  const scrollRef = useRef<HTMLDivElement>(null);

  // Load this conversation's history on mount. Returns [] for a brand-new
  // conversation (not yet persisted) or one that isn't ours (server 404s).
  useEffect(() => {
    let cancelled = false;
    loadConversation(conversationId).then((loaded) => {
      if (!cancelled) setMessages(loaded);
    });
    return () => {
      cancelled = true;
    };
  }, [conversationId]);

  // Keep the latest message in view as content grows.
  useEffect(() => {
    scrollRef.current?.scrollTo(0, scrollRef.current.scrollHeight);
  }, [messages]);

  async function send(e: FormEvent) {
    e.preventDefault();
    const content = input.trim();
    if (!content || streaming) return;

    setError(null);
    setInput("");

    // Mint ids up front. The user-message id doubles as the request's
    // idempotency key; the assistant id is captured in the closure below so
    // tokens route to THIS bubble by id, not by position.
    const userMessageId = crypto.randomUUID();
    const assistantMessageId = crypto.randomUUID();

    // Append the user turn and an empty assistant bubble we fill as tokens arrive.
    setMessages((current) => [
      ...current,
      { id: userMessageId, role: "user", content },
      { id: assistantMessageId, role: "assistant", content: "" },
    ]);
    setStreaming(true);

    try {
      // The handlers for every stream in this turn (the first, plus one per
      // resume). Tokens route to THIS bubble by id, not by position.
      let pendingCalls: ClientToolCall[] = [];
      const handlers: StreamHandlers = {
        onToken: (text) =>
          setMessages((current) =>
            current.map((m) =>
              m.id === assistantMessageId ? { ...m, content: m.content + text } : m,
            ),
          ),
        // Agent mode: append each tool step to this assistant bubble.
        onStep: (step) =>
          setMessages((current) =>
            current.map((m) =>
              m.id === assistantMessageId ? { ...m, steps: [...(m.steps ?? []), step] } : m,
            ),
          ),
        onClientToolCalls: (calls) => {
          pendingCalls = calls;
        },
      };

      await streamChat(
        { conversationId, message: { id: userMessageId, content }, assistantMessageId, mode },
        handlers,
      );

      // The model may ask the BROWSER to run tools (e.g. ask_user). The stream
      // ends when it pauses; we run the calls, send results, and keep going
      // until a stream finishes without asking for anything more.
      while (pendingCalls.length > 0) {
        const calls = pendingCalls;
        pendingCalls = [];
        const results = [];
        for (const call of calls) {
          results.push(
            await runClientTool(call, {
              ask: (question, options) =>
                new Promise<string>((resolve) => setAsk({ question, options, resolve })),
            }),
          );
        }
        await submitToolResults(assistantMessageId, results, handlers);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "chat failed");
    } finally {
      setStreaming(false);
      // Surface a new conversation in the sidebar / update its order & title.
      onTurnComplete?.();
    }
  }

  return (
    <div className="chat">
      <div className="messages" ref={scrollRef}>
        {messages.length === 0 && (
          <p className="muted empty">Ask me anything to get started.</p>
        )}
        {messages.map((m) => (
          <div key={m.id} className={`msg ${m.role}`}>
            {m.steps && m.steps.length > 0 && (
              <div className="steps">
                {m.steps.map((s, i) =>
                  s.kind === "call" ? (
                    <div key={i} className="step call">
                      🔎 <strong>{s.name}</strong>
                      <code>{stepInput(s.input)}</code>
                    </div>
                  ) : (
                    <div key={i} className={`step result${s.isError ? " err" : ""}`}>
                      ↳ {firstLine(s.preview)}
                    </div>
                  ),
                )}
              </div>
            )}
            <div className="bubble">
              {m.content ||
                (m.role === "assistant" && streaming ? "…" : "")}
            </div>
          </div>
        ))}
      </div>
      {ask && (
        <form
          className="askCard"
          onSubmit={(e) => {
            e.preventDefault();
            const answer = askDraft.trim();
            if (!answer) return;
            ask.resolve(answer);
            setAsk(null);
            setAskDraft("");
          }}
        >
          <p className="askQuestion">❓ {ask.question}</p>
          {ask.options.length > 0 && (
            <div className="askOptions">
              {ask.options.map((o) => (
                <button
                  key={o}
                  type="button"
                  onClick={() => {
                    ask.resolve(o);
                    setAsk(null);
                    setAskDraft("");
                  }}
                >
                  {o}
                </button>
              ))}
            </div>
          )}
          <div className="askInput">
            <input
              value={askDraft}
              onChange={(e) => setAskDraft(e.target.value)}
              placeholder="Type your answer…"
              autoFocus
            />
            <button type="submit" disabled={!askDraft.trim()}>
              Answer
            </button>
          </div>
        </form>
      )}
      {error && <p className="error composer-error">{error}</p>}
      <div className="modeToggle">
        {(["chat", "agent"] as const).map((mo) => (
          <button
            key={mo}
            type="button"
            className={mode === mo ? "active" : ""}
            onClick={() => setMode(mo)}
            disabled={streaming}
          >
            {mo === "chat" ? "Chat" : "Agent"}
          </button>
        ))}
        <span className="modeHint">
          {mode === "agent"
            ? "model calls search tools in a loop, and can ask you questions"
            : "always-retrieve grounding"}
        </span>
      </div>
      <form className="composer" onSubmit={send}>
        <input
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="Type a message…"
          disabled={streaming}
          autoFocus
        />
        <button type="submit" disabled={streaming || !input.trim()}>
          Send
        </button>
      </form>
    </div>
  );
}
