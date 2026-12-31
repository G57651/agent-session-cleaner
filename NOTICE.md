# NOTICE

This project adapts the source-discovery knowledge of **dsh-chat-import**.

- Upstream: https://github.com/Nwflower/dsh-chat-import
- Version referenced: 0.27.3 (2026-12-27 release)
- License: MIT
- Copyright (c) 2026 Nwflower
- Copyright (c) 2026 Scarlett

## What was adapted

- The registry idea: one descriptor per source with `roots`, `scan/collect`, and
  optional path matching.
- Default data-root layouts for Claude Code, Codex, Cursor, Gemini, Antigravity,
  Reasonix, opencode, MiMo Code, Kilo Code, ZCode, Grok Build, OpenClaw, Pi,
  oh-my-pi, jcode, Hermes, Kimi, Qoder, WorkBuddy, Qwen Work CN, CodeBuddy,
  Cherry Studio, openCoWork/NextCoWork, Continue, Cline, Goose, DSH, Zed, Crush,
  TeleAgent, Trae, Trae CN (ModularData/ai-agent database.db, 0.26.10), Doubao,
  Vibe, CodeArts, Copilot VS Code, and Copilot CLI.
- Path conventions for session directories, companion index files, subagent
  transcripts, and shared SQLite / IndexedDB databases.
- Content rules synced from the upstream discovery layer: Codex paged rollouts
  (thread id = first UUID in the file name, pages grouped per thread) and
  `.jsonl.zst` validation, Qwen's self-reject by `sessionId` and dual-slug
  copies, Grok Build's `summary.json` session marker, Trae's extra
  `workspaceStorage/state.vscdb` probe, per-source fallback project names, and
  Kimi's `kimi.json` / `workspaces.json` work-directory mapping.
- DSH 0.4 workspace storage (`$DSH_HOME/storages/workspace.json`) alongside the
  legacy `$DSH_HOME/profiles/<profile>/storages/workspace.json` (0.27.0).
- Safety-relevant conventions: self-rejecting scanners by path layout, skipping
  subagent transcripts, and treating shared databases as read-only summaries.

Upstream is an import tool; where its rules assume "unreadable sessions can
simply be skipped", this cleaner keeps them visible instead (for example a
damaged Codex `.jsonl.zst` is still claimed by file name), and it bundles every
file that belongs to one session (Codex pages, Qwen copies) so a clean never
leaves half a session behind. Codex subagent rollouts follow the same
"subagent" convention as Claude's `agent-*.jsonl` (hidden by default, listable
and cleanable with 「包含子代理」), rather than being dropped outright.

## What was not copied

- No DSH host integration, panel, tool registration, message parsing, or import
  pipeline code is included.
- The scanning and cleaning code here is a new, smaller implementation focused
  on measuring and moving session artifacts rather than converting transcripts.

The MIT license text of the upstream project is reproduced below.

---

MIT License

Copyright (c) 2026 Nwflower
Copyright (c) 2026 Scarlett

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
