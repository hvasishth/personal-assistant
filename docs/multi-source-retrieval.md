# Multi-source retrieval — design

Status: direction agreed 2026-11-27. The chat path has been refactored to the
unified shape below (facts + turns from one parse); the multi-source ingest
(email/docs) is designed here but not yet built.

## 1. What we're building

Not a chat app — a **personal assistant that indexes the user's content (chat,
email, docs, notes, …) and answers questions over all of it**, including
time-scoped ones: *"what did we decide last week?"* where the decision may live
in an email, a doc, or a chat turn.

## 2. The two-layer memory model

Everything retrievable lives in one of two layers. They answer different
questions and are good at different things, so we keep both — but they share one
query path.

| | **Content corpus** (backbone) | **Facts** (derived layer) |
|---|---|---|
| Rows | verbatim content chunks (chat turns, email chunks, doc chunks, notes) | distilled, deduped statements about the user |
| Date | **source metadata** (email sent-date, doc modified-date, msg ts) | `valid_from` / `created_at` (when learned) |
| Time filter | **hard** (`WHERE created_at ∈ window`) | **soft / none** |
| Good for | "what did we decide last week", verbatim + citable | stable profile, *current* state, contradiction resolution |
| Citation | the chunk itself + its source id | `source_message_id` → the origin chunk |
| Built by | ingest (embed on write) | extraction over the corpus |

### Why the corpus is the backbone, not facts-only

- **Lossless.** Extraction-only goes blind on anything the extractor missed
  (wrong phrasing, buried in a quoted reply). A "search all my stuff" product
  can't be lossy by construction.
- **Trustworthy dates.** "Last week" only works if the date is reliable. A raw
  email has a **sent-date in metadata**; an extracted fact's date is an LLM guess
  from messy content. The time filter must ride on metadata.
- **Verbatim + citable.** You can quote and link the actual source.

### Why facts still earn their place

- **Current state via supersession.** Five emails move the launch date; facts
  hold the one resolved "current" answer. Corpus retrieval alone hands you all
  five and makes the answer model sort it out.
- **Stable profile.** "My manager is X", "I prefer teal" — always-on grounding
  that must NOT be time-gated.

Both can cite (a fact links back via `source_message_id`), so citation is *not*
a differentiator — losslessness, trustworthy dates, and verbatim text are.

## 3. Data model

### Content corpus (generalize today's `messages`)

Today's `messages` table is this corpus in miniature. Generalize it:

- `surface TEXT` — `chat | email | doc | notes | voice`. Provenance **and** a
  retrieval filter ("only in emails"). Column already exists.
- `created_at TIMESTAMPTZ` — the **source metadata date**, not ingest time.
- `embedding vector(1024)`, `content_tsv` (generated), `content_hash` (dedup) —
  already present.
- A source-item grouping: a `conversation` generalizes to "a thread / a
  document". An email thread → a conversation; each email → turns; a doc → a
  conversation; each chunk → a turn.

### Facts (unchanged shape, extended reach)

`facts` already has `subject`, `valid_from`, `superseded_by`, `source_message_id`,
`embedding`, `content_tsv`. Extraction extends from chat messages to any source
item. A fact's `source_message_id` points at the content chunk it came from.

## 4. Ingest (per source)

A source adapter normalizes each source to the common content shape and, crucially,
supplies the **metadata date**. Ingest is idempotent (`content_hash` +
`ON CONFLICT DO NOTHING`), embeds on write, and optionally kicks off fact
extraction in the background.

```
source (email / doc / chat / notes)
  → adapter: normalize + metadata date + surface
  → chunk (see §5)
  → embed-on-write  → content corpus row
  → (optional) extract facts in background → facts row (linked to the chunk)
```

## 5. Chunking (the part that bites for email/docs)

Do **not** embed a whole email/doc as one vector — it averages across topics
into a mushy vector that matches nothing well, and you can't cite a sub-part.

- **Structure-aware splitting**, not fixed-size: paragraphs, headings, list
  items, and **quoted-reply boundaries** in email. (We already do this for
  notes: `splitNoteSections` on headings, `splitLongTurn` at paragraph breaks —
  generalize it per source.)
- **~200–400 tokens per chunk.** Smaller = sharper embedding = better precision
  for pinpoint recall. (Current ~800-token threshold is tuned for notes;
  email/doc want smaller.)
- **Small-chunk + neighbour hydration.** Embed small for precise *retrieval*,
  then at answer time pull the hit **plus surrounding chunks** for context and a
  quotable passage. `recall/repo.ts:neighbourTurns` already does this. (Overlap
  of ~1–2 sentences is the simpler alternative.)
- **Strip cruft before chunking:** signatures, legal footers, and the quoted
  thread history (usually keep only the new text per message). `content_hash`
  dedup collapses exact repeats across a thread.
- **Chunks inherit parent metadata** (date, sender, subject, thread id,
  `surface`), so filters work at chunk granularity while you can reassemble and
  cite the parent.

## 6. Unified retrieval (built — see `memory/retrieval.ts`)

One query understanding + one embedding drive both layers; both are hybrid and
fuse through the one shared RRF (`recall/fuse.ts`). The time filter is applied
**per source** — the one thing a naive single blended index gets wrong.

```
message ─▶ parseQuery (Haiku)  ─▶ { timeRange, keyTerms, surfaces, people, semanticQuery }
        └▶ embed(message, recentContext)         (one batch, reused)
                     │
        ┌────────────┴─────────────────────────────┐
   facts source                              content/turns source
   lexical(keyTerms) + vector(msg,ctx)       lexical(keyTerms) + vector(msg)
   time: soft/none                           time + surface: HARD WHERE
   └── RRF ──▶ top facts                     └── RRF ──▶ top chunks
        └───────────────┬────────────────────────────┘
                 system prompt (facts section + recall section)
```

**Filter policy per source** (the crux):

| parsed field | content corpus | facts |
|---|---|---|
| `timeRange` | hard `WHERE` | soft / ignored |
| `surfaces` | hard `WHERE` | n/a (no surface column) |
| `keyTerms` | lexical query | lexical query |
| `semanticQuery` | vector arm | vector arm |
| `people` | future: speaker filter | future |

On a parse failure, `parseQuery` falls back to `{timeRange:null, keyTerms:[],
semanticQuery:question}` — i.e. plain unfiltered semantic retrieval, which is the
old behaviour. So unifying adds capability without losing robustness.

## 7. Open questions

- **Routing.** Recall runs on every message, even "hi". A classifier could skip
  turn-recall for non-historical questions and save the parse + search.
- **Parse determinism / latency.** The parse is a per-message LLM call on the
  TTFT path (~1–2s) and non-deterministic (see `eval-hardening`). Consider a
  cheaper/deterministic date parser, or caching.
- **Near-duplicate across sources.** The same decision in an email + chat + doc.
  Exact dupes die to `content_hash`; near-dupes need dedup-at-fusion or a source
  preference.
- **Chunk size / overlap** need tuning against a real email/doc eval set.
- **Two evals.** The recall eval (`server/eval/`) scores turn retrieval; the
  fact/grounding path still has no eval of its own.

## 8. Current status

- Unified chat retrieval: **built** (`memory/retrieval.ts`, `recall/fuse.ts`
  generic). One parse + embed, two filter-aware sources, one fuser.
- Chat turns embed into the corpus on write (`routes/chat.ts`).
- Multi-source ingest (email/doc adapters + chunking): **designed here, not
  built.**
