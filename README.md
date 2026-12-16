<h1 align="center">Agent Foreman (派活监工)</h1>

<p align="center">
  <strong>Turn specialized coding AIs into one coordinated team — let any AI direct Codex, DSH &amp; Antigravity like a foreman</strong><br>
  The lead and collaborator agree on goals, discuss evidence, and review the actual deliverable before accepting it.
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue"></a>
  <img alt="Platform: macOS" src="https://img.shields.io/badge/platform-macOS-000000?logo=apple&logoColor=white">
  <img alt="Node 22 or newer" src="https://img.shields.io/badge/node-%E2%89%A5%2022-339933?logo=node.js&logoColor=white">
  <a href="README.zh-CN.md">中文</a>
</p>

Every top coding AI is heavily specialized: some excel at product reasoning, architecture and acceptance, others grind through well-defined implementation fast and reliably, others shine at front-end UI aesthetics, and others bring strong creative brainstorming and cross-domain review. Calling `codex exec` or a thin skill directly feels like mailing a postcard: twenty minutes of silence with no clue whether it hung or is thinking, no way for the worker to ask a question mid-task, and a bare "done" with no record of what it decided on its own.

**Agent Foreman** is an MIT-licensed skill and supervisor script. Claude Code, Codex, DSH, Antigravity, or any shell-capable coding agent can coordinate tasks, answer questions, and review the results.

## Default Roles &amp; Natural-Language Control

Works out of the box with sensible defaults, while letting you **change rules or route any task ad-hoc in plain natural language** (e.g., *"have Antigravity review this architecture first"*, *"send this page straight to DSH"*, or *"switch Codex default to ultrafast"*):

| Role | Default Trigger | Default Model &amp; Effort | Specialty |
|---|---|---|---|
| **Lead Foreman (any session)** | Your active session | Your choice (Claude / Antigravity / Codex / DSH, etc.) | Intent, product trade-offs, root-cause &amp; plan, real-evidence acceptance |
| **Codex** | Auto by role (primary) | Latest `sol` + high reasoning (`terra` sub-agent for computer use) | Implementation, tests, refactors, source research, data processing, packaging |
| **DSH** (optional) | Auto by role / **sub-dispatch** | `deepseek-flash` (DeepSeek V4.1 Flash) + high reasoning | Front-end UI design, layout, styling, and interactive components |
| **Antigravity** (optional) | Explicit mention (`--agent agy`) | `gemini-pro-orchestrator` (supports parallel sub-agents) | Deep consultation, ideation, cross-domain design review &amp; parallel research |

- **Executor sub-dispatch with recursion guard.** When a large task is handed to Codex and includes front-end UI work, Codex can sub-dispatch that slice to DSH on its own and integrate the result. Sub-agents read the original brief directly (no telephone-game paraphrasing), and `MATOU_FOREMAN_DEPTH` prevents runaway recursion.
- **No silent model fallback.** If a requested model (especially an explicitly chosen Antigravity model) is unavailable or out of quota, the task fails cleanly with the reason so you decide where to re-route it.

## What You Get

- **Live event stream.** Every step the worker takes (commands, file edits, progress milestones) streams out as one-line events — asynchronously into `Monitor` (e.g., Claude Code) or via long-timeout shell commands in other agents.
- **Traffic-aware stall detection &amp; retries.** Silence triggers a warning, then a same-session retry with backoff. On macOS, the supervisor checks network traffic via `nettop` so long silent generation is never mistaken for a hang.
- **Two-way communication.** Collaborators can challenge the plan with evidence. A blocking question returns exit code `7`. The lead can reply with `answer`, provide updates with `note`, and involve the user only when a decision requires them.
- **Shared handbook.** Copy the [default handbook](skills/agent-foreman/handbook.md) to `~/.claude/agent-foreman/handbook.md` to customize it across projects. You can also copy [kickoff.md](skills/agent-foreman/kickoff.md) and [review.md](skills/agent-foreman/review.md) into the same directory to edit them independently. Edits apply on the next turn. Move the file aside to restore the default. Run `guide` to see the active text.
- **Templates.** Copy the [brief](skills/agent-foreman/brief-template.md) or [delivery report](skills/agent-foreman/report-template.md) into the same directory under its original filename. Fill every field or write “None”. Changes leave past briefs intact. Delivery and review share the template captured at the start of the round. The runner flags missing or empty sections it recognizes in the initial brief and each report. The lead checks free-form text and evidence.
- **Delivery and review.** The collaborator reports artifacts, verification, tradeoffs, and gaps. The lead checks the result, fills verification gaps when possible, and leaves unverified outcomes pending. Recording a review makes no model call. Follow-up prompts include the handbook and feedback, which consume input tokens.
- **Parallel work &amp; timeout-proof watching.** Includes git worktree/branch parallel guidance; the supervisor runs detached from the watcher, so a 29-minute watch timeout (exit code `8`) never kills the worker — just re-attach with `watch`.
- **Persistent config &amp; live overrides.** Supports `~/.claude/agent-foreman/config.json` for default agent/model/effort/timeouts/retries, plus `MATOU_FOREMAN_ROLES_FILE` for per-agent roles, model/speed presets, and the sub-dispatch toggle.

## Optional Bonus with Matou Workbench

Agent Foreman is completely standalone and works in any terminal. When used inside the native [Matou](https://github.com/icesword0760/matou) terminal workbench:

- **Native Matou command.** Matching versions of Matou provide `mt-foreman`. Editing or resetting the handbook in Matou settings leaves standalone preferences intact.
- **Bottom-bar HUD:** Every dispatched task projects live into Matou's bottom `Agents` pill and hover card showing agent, task name, model, effort/speed tier, current step, and elapsed time.
- **Visual Dispatch Settings:** Define custom **roles** (e.g., primary dev, UI design, independent reviewer, research) independently of the underlying CLI (`Codex`, `DSH`, `Antigravity`) in **Settings → Dispatch** with live dual-perspective previews (lead roster + worker prompt) and instant effect.

## Requirements

- Node.js 22 or newer
- At least one logged-in worker CLI (recommended: [Codex CLI](https://github.com/openai/codex))
- macOS (developed and tested on macOS; `nettop` traffic-based stall detection is macOS-only)
- Optional: `dsh` CLI (front-end UI dispatch &amp; sub-dispatch)
- Optional: `agy` (Antigravity) CLI (explicit-mention consultation &amp; review)
- Any shell/skill-capable lead agent (e.g., [Claude Code](https://claude.com/claude-code), Codex, DSH, Antigravity)

## Install

As a Claude Code plugin:

```
/plugin marketplace add icesword0760/agent-foreman
/plugin install agent-foreman@agent-foreman
```

Or copy the skill manually (for Claude Code or other compatible agents):

```bash
git clone https://github.com/icesword0760/agent-foreman.git
cp -R agent-foreman/skills/agent-foreman ~/.claude/skills/
```

## Use

Ask your lead agent in plain language — for example:
- *"Hand the cart pricing engine and tests to Codex, and let it sub-dispatch the drawer UI to DSH."*
- *"Ask Antigravity to review this architecture plan first."*
- *"Set Codex default speed to ultrafast."*

To make your lead agent use Agent Foreman by default, add a line to your instruction file (`CLAUDE.md` / `AGENTS.md`):

```
When work is handed to Codex or split into sub-tasks for agents, load the agent-foreman skill first and follow it.
```

Commands in `skills/agent-foreman/scripts/foreman.mjs` (or `mt-foreman` inside Matou):

| Command | Purpose |
|---|---|
| `start <task> --cd <dir>` | Start a task; brief comes from stdin or `--brief <file>` (`--role <role>` to route by role with its model/effort/responsibilities injected, or `--agent codex\|dsh\|agy`; `--transcript <file>` to share the issuing conversation, repeatable `--image <file>` for screenshots) |
| `review <task> <round> accept/rework/decision` | Record acceptance, rework, or a pending user decision with reasons from stdin or `--message <file>` |
| `send <task>` | Continue the session with the previous review attached (`--image <file>` attaches images to this round only) |
| `watch <task>` | Re-attach to the live event stream |
| `answer <task> [n]` / `note <task>` | Answer an exit-code-7 question / leave a mid-run note |
| `transcript <task> [--last N\|--all]` | Used by workers: read the user's own words, image paths and main-session replies from the `--transcript` file, without tool output or secrets |
| `status <task>` / `stop <task>` | Inspect / stop and clean up |
| `roles` | Inspect active dispatch roles (v2 multi-role roster or legacy v1 per-agent niches) and their bound tools/models |
| `guide <kickoff\|brief\|report\|review\|parallel\|reference>` | Read kickoff rules, the brief, delivery report, review steps, parallel guide, or CLI reference on demand |
| `guide report <task> <round>` | Retrieve that round’s report template. Use kickoff or review in place of report for the corresponding rules |
| `models` | Show how model keywords currently resolve |

New tasks keep briefs, questions, drafts, mockups, evidence and reports in `.agent-foreman/<task>/` at the project root. Local Git exclusions keep these materials out of commits. Only final deliverables belong in version control. The task index lives in `~/.agent-foreman/runs/`. Older tasks stay in place. Use `status` to list tasks and `status <task>` to locate their materials. See [`reference.md`](skills/agent-foreman/reference.md) for all flags, event symbols, and exit codes.

## Safety: Read This

By default Codex runs **without a sandbox and without approval prompts** (`danger-full-access`, approval policy `never`), matching how most people run Codex by hand so it can run `git add`, start dev servers, open browsers, and call MCP tools. That means **the brief is the only guardrail against paid, external, or irreversible actions**: list them under "must ask first" in every brief. The supervisor's run rules forbid `git push` and only allow commits when explicitly requested. Pass `--sandbox` for tasks that must stay strictly inside their working directory.

## Language

The skill instructions, brief template, supervisor events, and run rules are written in Chinese. Major models handle them cleanly, and you can talk to your lead agent in any language while seeing Chinese event lines.

## Tests

```bash
node --test skills/agent-foreman/tests/*.test.mjs
```

Tests run against local mock `codex`, `dsh`, and `agy` executables with no network or accounts required.

## License

MIT

## Maintaining shared defaults

Run `node tools/sync-matou.mjs ../matou` from the repository root to compare the handbook, kickoff rules, brief, report, review steps, and parallel guide. Add `--write` to copy those defaults from a Matou checkout. The commands, runtime logic, and skill entry points are maintained separately. Personal settings stay local.
