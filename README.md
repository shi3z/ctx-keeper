# ctx-keeper

**One tool to forget on purpose and recover on purpose — for AI coding agents that run in tmux.**
It works the same way for [housho-code](#agent-kinds), [Claude Code](#agent-kinds) and agy (Google Antigravity CLI).

```
ctx-keeper status             # how big is every agent's conversation, and what should be done about it?
ctx-keeper note "..."         # the agent writes down what it must never forget
ctx-keeper recover            # after a restart: notes + handoff memo + role docs + recent activity
ctx-keeper compact <agent>    # Claude Code only: send /compact
ctx-keeper rotate  <agent>    # restart in a NEW conversation, with a handoff memo
```

## The problem

A long-running agent does not fail loudly. Its conversation just grows, and then:

- replies get slower and more expensive (every turn re-reads a huge context);
- answers degrade: the same mistakes return, instructions from the beginning are diluted, empty replies appear;
- the built-in fix (auto-compaction) is lossy and **stacks**: after the 5th or 10th compaction the agent is working from a summary of a summary of a summary;
- a human, or a supervising agent, has no common way to *see* this across different agent products, and restarting an agent by hand means losing what it knew.

If you run a fleet (a few agents or forty), you need three things: a **common measure**, a **safe way to start fresh**, and a **way for the fresh agent to get its bearings back**. That is all this tool does.

## What it does, and why that helps

| Part | What it does | Effect |
|---|---|---|
| `status` | Reads each agent's own transcript and reports size, compaction count, trailing empty replies and idle time, then an advice: `ok` / `warn` / `compact` / `rotate`. Same table for all three products. | You see trouble *before* quality collapses, and a supervisor (human or AI) can act on a shared rule instead of a feeling. |
| `note` | Appends one line to the agent's own notes file. | Role, promises, rules and in-flight work live **outside** the conversation, so they survive any amount of forgetting. |
| `rotate` | Writes a handoff memo (notes + the last exchanges), stops the agent, and starts a **new** conversation with the original launch options and model settings. Its first message is short: "run `ctx-keeper recover`". | The context goes from hundreds of thousands of characters back to a few thousand, with nothing important lost. The old transcript is never touched. |
| `recover` | Prints the agent's notes, the latest handoff memo, role documents in its working directory, and (optionally) anything a project hook adds, such as recent mail or tickets. | The fresh agent rebuilds its working picture in one step instead of guessing. |
| `compact` | Sends `/compact` with instructions about what to keep (Claude Code only). | A cheaper, lighter forgetting for agents that are only moderately long. |

Concrete numbers from the implementation (not a benchmark of answer quality — see [Limits](#limits)):

- `recover` prints roughly **6 KB** (measured: 6.4 KB on a real agent), whereas the conversations it replaces were **100–600 K characters**.
- Measuring the Claude Code transcripts naïvely (counting every byte) over-counted by **more than 10×** on one agent, because screenshots are stored inline as base64. ctx-keeper counts text and tool-call arguments only. Without that correction the advice would have said "rotate" for healthy agents.
- On a fleet of about 40 agents it flags a handful (roughly 5–8) for rotation at any moment; the rest stay untouched.

## Safety properties (by design)

- **Never interrupts live work.** `rotate` and `compact` refuse if the conversation changed in the last 3 minutes, and for housho if a request is in flight (open connection).
- **Never force-kills.** It asks the agent to stop (SIGINT for housho, `Ctrl-C` twice for the others). If the process does not exit, it aborts and leaves the handoff memo behind.
- **Never deletes a transcript.** The old conversation stays where its tool put it; the handoff memo points to it.
- **Secrets are not left on disk.** Environment variables that only the agent process had (model names, base URLs, tokens…) are re-exported by a launch script that deletes itself as its first action.
- **Memos and notes are private** (`0600`, in a `0700` directory).
- **Read-only by default.** `status` and `recover` only read. The agy exporter opens the conversation database read-only.

## Install

```sh
git clone <this repo> && cd ctx-keeper
npm test                       # unit tests, Node >= 18, no dependencies
ln -s "$PWD/src/cli.mjs" ~/.local/bin/ctx-keeper
```

Requirements: Linux (it reads `/proc`), `tmux`, Node >= 18; Python 3 only for agy support.

## Usage

```sh
ctx-keeper status                   # table; add --json for machines
ctx-keeper note "Report to the lead every morning at 9; currently verifying experiment 12"
ctx-keeper recover                  # run this FIRST after any restart, rotation or compaction
ctx-keeper rotate my-agent --dry    # show the plan, change nothing
ctx-keeper rotate my-agent          # <agent> = tmux session name, pane id (%12) or agent id
```

Tell your agents two rules (put them in their system prompt or onboarding):

1. *At each milestone, run `ctx-keeper note "..."` with roles, promises, rules and work in progress.*
2. *After a restart, rotation or compaction, run `ctx-keeper recover` first and read it.*

### Advice thresholds

| Kind | `warn` | `compact` / `rotate` |
|---|---|---|
| housho-code | 350 K chars | 600 K chars; or 3 empty replies in a row; or ≥ 15 % empty in the last 50 |
| Claude Code | 300 K chars *since the last compaction* | 450 K → `compact`; ≥ 4 compactions and ≥ 300 K → `rotate` |
| agy | 300 K chars | 450 K chars → `rotate` |

(housho-code forgets old, large tool output by itself, so its bar is higher.) Edit `LIMITS` in `src/lib.mjs`.

## Agent kinds

- **housho-code** — transcripts in `~/.housho/sessions/*.jsonl`.
- **Claude Code** — transcripts in `~/.claude/projects/<cwd>/<session>.jsonl`; the running process's session id is read from `~/.claude/sessions/<pid>.json`, so several agents in one folder are not confused. Compaction is detected from `compact_boundary` records.
- **agy (Antigravity CLI)** — conversations are SQLite + protobuf; `scripts/agy_export.py` decodes them read-only (format worked out by [shi3z/agent_logviewer](https://github.com/shi3z/agent_logviewer)). When the working directory is `$HOME`, the conversation cannot be identified and the agent is reported as `?`.

Very large transcripts: only the last 48 MB are read; the compaction count is then "within that window".

## Configuration (environment variables)

| Variable | Meaning | Default |
|---|---|---|
| `CTX_KEEPER_LANG` | `en` or `ja` | from `LANG` |
| `CTX_KEEPER_HOME` | where notes, memos (`handoff/`) and the log go | `~/.ctx-keeper` |
| `CTX_KEEPER_TMUX_TMPDIR` | tmux socket directory, if non-standard | — |
| `CTX_KEEPER_ID` | identity of the calling agent | its tmux session + pane |
| `CTX_KEEPER_IDS_CMD` | command printing `<pane>\t<id>` lines, to give panes stable identities (e.g. an address) | tmux names |
| `CTX_KEEPER_RECOVER_HOOK` | command whose output is appended to `recover` (recent mail, tickets, …); gets `CTX_KEEPER_ID` | — |
| `CTX_KEEPER_HOUSHO_LAUNCH` | command used to relaunch housho (a wrapper may add `--user-id` etc.) | `housho-code` |
| `CTX_KEEPER_DOCS` | role documents `recover` shows from the agent's working directory | `ROLE.md,CLAUDE.md,AGENTS.md,README.md` |
| `CTX_KEEPER_COMPACT_MESSAGE` | text sent by `compact` | built-in |

## Tested

- 7 unit tests (`npm test`): measuring (including the image-inflation case), advice levels, handoff memo contents, launch-argument rewriting and quoting, message language.
- **End to end with real Claude Code** in a throw-away tmux session: `rotate` stopped it, relaunched it with the original options, and the new conversation ran `ctx-keeper recover` by itself; the launch script removed itself.
- On a live fleet of about 40 agents: `status` works for housho-code, Claude Code and agy; `rotate --dry` was checked for all three kinds.

## Limits

- **No quality benchmark.** This repository does not claim that answers get better by a measured amount. The claim is narrower and checkable: the context is smaller, what must be remembered is stored outside it, and nothing is deleted.
- The handoff memo's automatic excerpt is crude (last ~14 substantial messages, 500 chars each). Its real value is the agent's own `note` lines — an agent that never writes notes recovers much less.
- Thresholds are heuristics from one fleet; tune `LIMITS`.
- `rotate` for housho and agy was verified with `--dry` and by construction (same mechanism as the Claude Code run), not by a live run in every kind.
- Linux only; one machine per invocation.

## License

Not yet chosen. Until one is added, all rights are reserved by the author.
