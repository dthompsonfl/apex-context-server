# Apex vs Kilo Code: indexing and retrieval source review

**Status:** source-level review, 2026-12-12. This is not a benchmark and does not
establish that either system retrieves better code. "Best in the world" is not a
claim that can be proven from architecture alone.

## Reviewed sources

- Kilo Code, `Kilo-Org/kilocode` at `main`, package `packages/kilo-indexing`
  (`package.json`, `src/indexing/index.ts`, `src/indexing/search-service.ts`,
  `src/indexing/processors/parser.ts`, `src/tree-sitter/languageParser.ts`, and
  the `vector-store` directory).
- Apex Code Intelligence V2 in this repository: `opencode/v2/engine/` and the
  native plugin in `opencode/v2/index.ts`.

Both are local-first coding-agent indexes, but they optimize for different
things.

## What Kilo Code does

- **Parsing and chunking:** tree-sitter WASM grammars loaded on demand for about
  27 languages (JS/TS/TSX, Python, Rust, Go, C/C++, C#, Ruby, Java, PHP, Swift,
  Kotlin, CSS, HTML, OCaml, Solidity, TOML, Vue, Lua, Zig, Elixir and others).
  Chunks come from tree-sitter captures with minimum/maximum size bounds,
  markdown section chunking, and line-based fallback chunking.
- **Embeddings:** embedding models are resolved through a model registry and
  produced by Kilo gateway, Amazon Bedrock, or OpenAI-compatible embedders.
  An embedding profile records model identity.
- **Storage:** LanceDB (embedded) or Qdrant (server) vector stores. Search is
  nearest-vector search with a directory prefix, minimum score and result cap.
- **Freshness and worktrees:** file watcher, orchestrator, cache manager, and a
  baseline-plus-overlay scheme for worktrees; the overlay merges baseline and
  delta results at query time.
- **Search shape:** the reviewed search service is vector-only. It has no BM25,
  exact-symbol, literal or compiler-graph channel.

## What Apex does

- **Parsing:** TypeScript compiler-backed syntax for TS/JS, embedded
  Vue/Svelte/Astro scripts, explicit declaration heuristics for several other
  languages, and plain-text fallback.
- **Retrieval channels:** exact declaration/path, punctuation-sensitive literal,
  SQLite FTS5 BM25, optional exact cosine over local embeddings, and a bounded
  compiler graph of calls/references/imports. Channels are fused with weighted
  reciprocal rank fusion, then locally reranked when configured.
- **Query handling:** deterministic intent classification, scope filters before
  ranking, graph expansion with hop/depth bounds, per-file diversity caps, and
  hash-verified snippets.
- **Storage and operations:** one SQLite database per workspace, a single writer
  lock, durable dirty markers, recursive watcher plus periodic reconciliation,
  cache pruning, and no external vector database.
- **Bounds:** dense vectors default to 10,000 and cap at 200,000. Search streams
  int8 sketches with keyset pagination, keeps a bounded candidate set, and
  exactly rescoring only those candidates. Memory is bounded, but latency is
  still linear in the number of stored vectors.

## Scorecard

| Capability | Apex | Kilo Code |
|---|---|---|
| Language breadth | TS/JS deep, optional tree-sitter for other languages, heuristic fallback | tree-sitter for ~27 languages |
| Symbol structure | compiler AST for TS/JS; generic tree-sitter declarations elsewhere | tree-sitter captures and per-language queries |
| Lexical / BM25 channel | yes (FTS5) | no |
| Exact symbol and literal channel | yes | no |
| Dense vector search | IVF over int8 sketches + exact rescore, full-scan fallback | ANN via LanceDB/Qdrant |
| Hybrid fusion | weighted RRF | vector results only |
| Compiler call/reference graph | yes | no |
| Optional reranking | yes, local endpoint | not in reviewed search service |
| Incremental watcher | yes | yes |
| Worktree strategy | separate isolated store per worktree | shared baseline + overlay |
| External vector service | none (SQLite) | LanceDB embedded or Qdrant |
| Embedding provider breadth | loopback Ollama / OpenAI-compatible | Kilo gateway, Bedrock, OpenAI-compatible |
| Agent-facing guidance | injected session guidance + tools | tools only in reviewed package |

## Where Apex leads, where Kilo leads

**Apex leads** on code-aware ranking: it can combine exact declaration matches,
literal matches, BM25, embeddings and compiler relationships, and it can expand
around verified seeds. That is a materially richer retrieval surface for
navigation and impact questions than pure vector search.

**Kilo leads** on breadth and scale: many more languages are parsed structurally,
and an ANN vector store scales to far more chunks than Apex's linear
prefilter-and-rescore search. Kilo's baseline/overlay design also avoids
re-embedding unchanged files for every worktree.

Neither lead decides retrieval quality. The only honest way to settle that is a
held-out benchmark on real repositories with fixed judgments, the same embedding
model and equal context budgets, followed by coding-task outcome tests.

## Changes made from this review

- Dense retrieval now stores an int8 sketch beside each exact vector, streams
  sketches with keyset pagination, keeps a bounded candidate set, and exactly
  rescores only the survivors. This removes the old 64 MiB query-memory ceiling
  and raises the configured vector cap to 200,000 without giving up exact final
  ranking.
- An IVF candidate index (deterministic sparse projection, k-means, nearest
  centroid probing, incremental assignment) now shortlists dense candidates.
  It falls back to the exact full scan whenever the probe set is too small or
  too large, so a skewed corpus cannot silently lose recall.
- Non-TypeScript files are parsed with tree-sitter when the optional grammar
  runtime is installed, with the existing heuristics as the fallback.
- Embedding API breadth now includes HuggingFace Text Embeddings Inference
  (`tei`) alongside Ollama and OpenAI-compatible local servers.
- Search results now expand a matching fragment to its full enclosing symbol
  when the response budget allows, so an agent editing or refactoring sees the
  complete declaration instead of a middle slice.
- Markdown files use heading-aligned chunk boundaries (ignoring headings inside
  fenced code blocks), matching a useful part of Kilo's markdown sectioning.
  The parser profile was bumped so existing caches re-chunk.
- The V2 plugin injects concise Apex tool-routing guidance into every primary
  session request, so agents see the index and retrieval tools even when a
  model would otherwise default to raw shell search.
- Installer output with absolute machine paths is no longer tracked, and the V1
  installer re-anchors a relocated manifest when its static assets still match.

These are integration and retrieval-quality improvements, not a head-to-head
win over Kilo.

## Highest-value gaps to close

1. **Vector scale:** IVF is now integrated, but it still needs a 100k+ vector
   recall/latency benchmark and eventually a graph-based index (HNSW) or a
   measured nprobe policy. A workspace above `APEX_V2_MAX_VECTORS` still falls
   out of dense retrieval entirely.
2. **Language breadth:** the tree-sitter layer is integrated with generic
   declaration extraction. Per-language queries (and more grammars) would close
   the precision gap with Kilo's hand-written queries.
3. **Provider breadth:** TEI is added. Hosted providers should remain opt-in
   only; local-first and loopback-only defaults should not change.
4. **Worktree efficiency:** consider a shared immutable baseline plus authorized
   per-worktree overlay instead of a full separate index per worktree.
5. **Independent evaluation:** build a comparison harness against Kilo and
   native grep/read on the same corpus before making any "best" claim.

## Non-claims

- No head-to-head retrieval benchmark was run for this review.
- No agent-task outcome benchmark was run.
- Apex is not claimed to be "the best RAG system in the world". The source
  review supports "Apex has the richer code-aware fusion of the two systems
  reviewed", not a global ranking.
