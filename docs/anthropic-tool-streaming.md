# How Anthropic streams tool-call requests (and how to parse them)

This is the reference for extending `server/src/llm/anthropic-stream.ts`
(`parseAnthropicStream`) so the **real** provider drives the agent loop. The
request side is already done — `llm/anthropic.ts` sends `tools: [...]` in the
body. What's left is: when the model answers with a tool call, emit our
normalized event `{ type: "tool_use", id, name, input }`, and carry the
`stop_reason` on the final `done`.

## The shape of a streamed message

A streamed response is a sequence of SSE events. Every **content block** (a text
block or a tool_use block) is framed the same way: one `content_block_start`, one
or more `content_block_delta`, one `content_block_stop`. A single turn can
contain several blocks at different `index` values — e.g. some text **and** one
or more tool calls (parallel tool use). The message ends with `message_delta`
(carrying `stop_reason`) then `message_stop`.

## A tool call on the wire

```
event: message_start
data: {"type":"message_start","message":{...}}

event: content_block_start
data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_01AbC...","name":"search_memory","input":{}}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\"query\":\"la"}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"unch date\",\"source\":\"any\"}"}}

event: content_block_stop
data: {"type":"content_block_stop","index":0}

event: message_delta
data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":42}}

event: message_stop
data: {"type":"message_stop"}
```

Key points:
- **`content_block_start`** carries the tool call's **`id`** and **`name`**. Its
  `input` is an empty `{}` placeholder — the real arguments stream next.
- **`content_block_delta` / `input_json_delta`** streams the tool arguments as
  **fragments of a JSON string** (`partial_json`). Each fragment is *not* valid
  JSON on its own — you concatenate them, and only the full string parses.
- **`content_block_stop`** means that block is complete — now `JSON.parse` the
  accumulated string to get the `input` object.
- **`message_delta`** carries `delta.stop_reason`, which is **`"tool_use"`** when
  the model wants a tool (vs `"end_turn"` for a normal answer).

Text blocks interleave with the same framing: `content_block_start` with
`content_block.type === "text"`, then `content_block_delta` with
`delta.type === "text_delta"` (`delta.text`), then `content_block_stop`.

## What `parseAnthropicStream` needs to do

Keep a small per-`index` accumulator, because blocks interleave and parallel tool
calls share one turn:

```
state: blocks = {}          // index -> { id, name, json }
       stopReason = undefined

on content_block_start:
    if content_block.type === "tool_use":
        blocks[index] = { id: content_block.id, name: content_block.name, json: "" }
    // text blocks need no state

on content_block_delta:
    if delta.type === "text_delta":
        yield { type: "text", text: delta.text }           // (as today)
    if delta.type === "input_json_delta":
        blocks[index].json += delta.partial_json            // accumulate, don't parse yet

on content_block_stop:
    if blocks[index]:                                       // a tool_use block closed
        const raw = blocks[index].json.trim()
        const input = raw ? JSON.parse(raw) : {}            // empty -> {}
        yield { type: "tool_use", id: blocks[index].id, name: blocks[index].name, input }
        delete blocks[index]

on message_delta:
    stopReason = data.delta.stop_reason                     // capture "tool_use" | "end_turn" | ...

on message_stop:
    yield { type: "done", stopReason, usage }
```

## Edge cases that will bite

- **No-argument tool call:** some calls stream no `input_json_delta` (or a single
  `""`). The accumulator is `""`, and `JSON.parse("")` throws — treat empty as
  `{}` (the snippet above does).
- **Never parse a single `partial_json`.** It's a mid-string fragment. Only the
  concatenation across all deltas for that index is valid JSON.
- **Key accumulators by `index`,** not globally — a turn can have two tool calls
  streaming at once (index 0 and index 1).
- **Ignore unknown events** (`ping`, future types) rather than erroring.
- **Always `JSON.parse`**, never string-match the input — escaping of
  slashes/unicode varies by model.
- **Errors:** on an SSE `error` event (or a transport failure), yield
  `{ type: "error", message }`, matching the current parser.

## After parsing — the loop already handles the rest

Once you emit `{ type: "tool_use", id, name, input }` and a `done` with
`stopReason`, `agent/loop.ts` takes over: it records the assistant turn (its text
*and* `tool_use` blocks), runs the tool, appends a `tool_result` block keyed by
`tool_use_id`, and re-calls the model. Our `ChatMessage.content` already supports
content blocks, so the assistant turn you send back carries the `tool_use`
blocks, and the follow-up user turn carries the `tool_result` blocks — no further
provider changes needed.

The fake provider already emits these exact events, so you can diff its behaviour
against the real stream while you build.

Reference: Anthropic Messages streaming + tool use (the `content_block_*` /
`message_delta` event sequence above).
