---
name: orchestrate
description: Conduct the Thetaone workflow from a thin agent such as Antigravity by delegating planning, implementation, and cross-model review to Claude and Codex CLI sessions, without MCP servers or desktop UI control.
---

# Orchestrate

Act as a thin conductor. CLI sessions do the work with the existing skills; you choose the stage, pass context, triage findings, and report. Do not write the plan, the code, or the review yourself.

## Communication

When running as the Claude Code plugin, resolve Thetaone skill handoffs within the `tto` plugin. In other environments, use that installation's skill names. Preserve project rules. When explaining results or asking a question, apply the installed `ste-explain` skill; if it is unavailable, keep terms consistent and distinguish evidence from assumptions.

## Helper and roles

Run `scripts/tto-agent.mjs` from this skill's directory with Node.js 22 or later, or Bun. Use its absolute path. It supports macOS and needs authenticated `claude` and `codex` CLIs.

```sh
node <skill-dir>/scripts/tto-agent.mjs discover
node <skill-dir>/scripts/tto-agent.mjs resolve <role>
node <skill-dir>/scripts/tto-agent.mjs <role> --cwd <directory> --prompt-file <file> [--resume <id>]
```

| Role | Use | Permissions |
| --- | --- | --- |
| `plan` | Clarify and create the issue | Reads code and uses connected tools such as Linear. Editing tools are disabled. |
| `worker` | Implement, fix, commit, open the PR | Unattended with every permission. The session persists for `--resume`. |
| `review` | Cross-model and PR review | Read-only and not persisted; see the isolation limits below. |

The bundled [models.json](models.json) holds overridable defaults. Overrides apply in this order: `--provider`/`--model`; `TTO_<ROLE>_PROVIDER`/`TTO_<ROLE>_MODEL`; the project's `.tto/models.json`; `~/.config/tto/models.json`; the bundled file. Change a provider together with its model, and use the same overrides when you resume a session.

The `worker` edits files and runs commands without asking, and its permissions are not confined to `--cwd`. Run it only in a trusted repository, in the dedicated Git worktree for the ticket. State the worktree path and permitted actions in its prompt. In `plan`, a Claude session can still run shell commands: its no-edit instruction is not a sandbox. The helper fails a `plan` run if tracked files, the index, or HEAD change, and lists new untracked files in `changedPaths`; inspect them.

User and project settings, hooks, MCP servers, plugins, and Codex execpolicy rules are not loaded for `review`, so project instructions held there do not reach the reviewer. Limits remain: organization-managed settings and hooks still apply; a Codex reviewer can read files outside the repository that the user can read, and can use its built-in web search.

## Pass work to a session

Each new session knows only its prompt. Give it the ticket link, acceptance criteria, working directory, decisions already made, the stage's stopping point, and the skill to use. Skill names differ between installations. Tell the session to invoke the named skill, and give the absolute path of its SKILL.md to read if invocation is unavailable. If the skill is not installed, say so and pass the necessary instructions directly.

Runs can take a long time. Run the helper in the background when your environment limits command duration, and do not start a second worker in the same worktree. Stopping the helper also stops its session; use `assignedSessionId` or `sessionId` to resume an interrupted Claude session.

### Progress reporting (heartbeat)

While a role runs, the helper writes one short line to stderr for each session start, tool call, and outcome. Stdout still holds only the final JSON object, so capture the two streams separately; never combine them with `2>&1`. Write both files outside the worktree, because new files in the repository make a `review` run fail with `working_tree_changed`. For example, add `>"${TMPDIR:-/tmp}/tto-result.json" 2>"${TMPDIR:-/tmp}/tto-progress.log"`, with different names for concurrent runs. Pass `--quiet` (or `--no-progress`) only when nobody reads stderr.

```text
[14:03:12] worker(<model>) Edit src/app.ts
[14:03:40] worker(<model>) Bash: bun run test
```

- During `plan`, `worker`, and `review` runs, set a short notification or check interval of about 60–90 seconds.
- At each check, read the latest progress lines and relay a 1–2 line factual update: the stage, elapsed time, and current tool, file, or command.
- Do not interrupt, prompt, or restart the session to get a status. Do not guess at progress, remaining time, or results.
- If there is no new line, say so and give the time of the last one. Silence is not evidence of a stall: long commands and model reasoning print nothing, and a Claude reviewer has no tools to report.
- Progress lines are not results. Judge the outcome only from the final JSON. Redaction in these lines is best effort, so apply the confidentiality rule below before you relay them.

## Stages

Invoking this skill for a ticket requests the whole workflow through PR review; honor narrower requests and project approval rules. Do not add approval gates between stages. Skip a stage whose outcome already exists: for example, start at stage 3 when given a clear issue. Merge and deployment are outside this workflow.

1. **Clarify** (`plan`, `clarify`): only when the problem, scope, or success criteria are unclear. Relay the session's questions to the user, then resume it with the answers.
2. **Create the issue** (`plan`, `create-linear-issue`): resume the clarify session if there is one. Record the issue link.
3. **Implement** (`worker`, `implement`): `implement` normally continues to commit and PR. Explicitly tell the worker to stop after implementation and checks, without committing, pushing, or creating a PR, and to return the worktree path, changed files, and check results. Record the session ID.
4. **Cross review** (`review`, `cross-review`): follow that skill on the worker's uncommitted diff in its worktree. If it is not installed, use this skill's helper with these safeguards:
   - Run `resolve review` and compare it with the worker's `model`. If they are the same, apply an authorized override or report that the review was not cross-model.
   - List untracked files with `git status --short --untracked-files=all`. The diff goes to the reviewer's provider, so never send unrelated or sensitive files: pass only the ticket's files with repeated `--path` options.
   - Run `review --diff` and request findings with severity, file and line, failure condition, and evidence.
5. **Skeptical triage**: mark each finding confirmed, rejected, or unverified against the code and requirements. Resume the worker with confirmed findings and their evidence; ask it to reproduce, fix, and rerun affected checks. Let it dispute a finding with evidence.
6. **Commit and PR** (`worker --resume`, `smart-commit`): commit, push, and create or update the PR. Record the PR link and head commit.
7. **PR review** (`review`, `review-pr`): the reviewer cannot use GitHub. Supply the PR diff with `--diff --base <base>` from a clean worktree at the PR head, the acceptance criteria, and the review instructions. Confirm that the PR head is still the reviewed commit, then post the result as a normal PR comment. A full workflow request authorizes that comment.

### Limit repair rounds

Run stages 4 and 5 once by default. Run a second round only when confirmed critical or major findings required changes. Never exceed two repair rounds. After the limit, stop changing code and report the remaining findings. If a confirmed critical or major finding remains, ask the user before stage 6.

This repair loop covers only the local diff before a PR exists. After stage 7, report findings to the user and do not resume the worker to fix them unless the user authorizes it, as `implement` requires.

## Handle failures

The helper prints one JSON object with `ok`, `error`, `exitCode`, `sessionId` or `threadId`, `result`, and the `raw` output. For Claude, `raw.stdout` holds the final result event, not the whole event stream. Exit code 1 is a failed run; 2 is a usage or configuration error. Judge success by `ok`, never by a CLI's `subtype` or by encouraging text.

When a model or CLI fails, report the failed model ID and raw error verbatim, and stop that stage. Do not switch models, providers, or roles unless the user or configuration says so. Preserve completed work and the session ID.

`ok: true` means that the CLI run completed. It does not prove that the task is correct: check the worktree, diff, and reported checks before advancing.

## Reporting rules

These rules are mandatory for the conductor, including Antigravity:

- Copy numbers, errors, statuses, model IDs, commit IDs, and file/line evidence exactly from the output.
- Exception for confidentiality: replace secrets, tokens, credentials, and signed URLs with `[REDACTED]` and say that you did. This applies to relayed errors and `raw` output too. Keep the surrounding numbers, errors, and statuses verbatim.
- Do not exaggerate, downplay, or speculate beyond the observed output. Do not turn "tests passed" into "works in production", or an empty review into "no defects".
- Label anything not observed or checked as **unverified**. Attribute a session's own claims to that session unless you confirmed them.
- Report failed, skipped, and incomplete stages as such. Never describe a stage that did not run as complete.

Finish with the stages run and skipped, the roles and models used, issue and PR links, check results, each finding with its triage status, repair rounds used, and unverified items.
