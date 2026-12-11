# NOTICE

This project adapts the source-discovery knowledge of **dsh-chat-import**.

- Upstream: https://github.com/Nwflower/dsh-chat-import
- Version referenced: 0.26.10 (2026-12-09 source snapshot; discovery sync covers
  0.26.5–0.26.10: Codex `.jsonl.zst` compressed archives, openCoWork / NextCoWork,
  JCode, and Cherry Studio sources, the TeleAgent three-level path chain
  `$TELEAGENT_HOME` > `$XDG_DATA_HOME/TeleAgent` > `~/.local/share/TeleAgent`, and
  the Trae CN `ModularData/ai-agent/database.db` encrypted store, which our `trae`
  source already claims as a superset: the DB plus its WAL sidecar and the
  snapshot / inbox session directories)
- License: MIT
- Copyright (c) 2026 Nwflower
- Copyright (c) 2026 Scarlett

## What was adapted

- The registry idea: one descriptor per source with `roots`, `scan/collect`, and
  optional path matching.
- Default data-root layouts for Claude Code, Codex (incl. `.jsonl.zst` archives),
  Cursor, Gemini, Antigravity, Reasonix, opencode, MiMo Code, Kilo Code, ZCode,
  Grok Build, OpenClaw, Pi, oh-my-pi, Hermes, Kimi, Qoder, WorkBuddy, Qwen Work CN,
  CodeBuddy, Continue, Cline, Goose, DSH, Zed, Crush, TeleAgent, Trae, Doubao, Vibe,
  CodeArts, Copilot VS Code, Copilot CLI, openCoWork / NextCoWork, JCode, and
  Cherry Studio.
- Path conventions for session directories, companion index files, subagent
  transcripts, and shared SQLite / IndexedDB databases.
- Safety-relevant conventions: self-rejecting scanners by path layout, skipping
  subagent transcripts, and treating shared databases as read-only summaries.

## What was not copied

- No DSH host integration, panel, tool registration, message parsing, or import
  pipeline code is included.
- The scanning and cleaning code here is a new, smaller implementation focused
  on measuring and moving session artifacts rather than converting transcripts.

The MIT license text of the upstream project is reproduced below.

---

## Bundled runtime

`dist/AgentSessionCleaner.exe` embeds the Node.js runtime (MIT, Copyright Node.js
contributors). Its license text is included next to the EXE in `README.txt`, and
a copy lives in `assets/node-LICENSE.txt` for offline builds.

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
