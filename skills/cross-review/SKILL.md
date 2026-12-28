---
name: cross-review
description: Have a different model critically review a local git diff or design proposal in a read-only CLI session, then triage its structured findings against the evidence before anything is committed.
---

# Cross Review

Obtain an adversarial second opinion on local changes or a design from the `review` role. This skill does not edit code, commit, or publish. For an existing pull request, use `review-pr`.

## Communication

When running as the Claude Code plugin, resolve Thetaone skill handoffs within the `tto` plugin. In other environments, use that installation's skill names. Preserve project rules. When explaining findings, apply the installed `ste-explain` skill; if it is unavailable, keep terms consistent and distinguish evidence from assumptions.

## Helper

Run `scripts/tto-agent.mjs` from this skill's directory with Node.js 22 or later, or Bun. Use its absolute path, because the working directory is the target repository. It supports macOS and needs an authenticated `claude` or `codex` CLI.

The bundled [models.json](models.json) holds overridable defaults for each role. Overrides apply in this order: `--provider`/`--model`; `TTO_REVIEW_PROVIDER`/`TTO_REVIEW_MODEL`; the project's `.tto/models.json`; `~/.config/tto/models.json`; the bundled file. Change a provider together with its model. Do not edit the bundled file for one project.

The reviewer should be a different model from the author. If you know that the author's model equals the resolved `review` model (`resolve review` prints it), ask for or apply an authorized override, or state that the review was not cross-model.

## Run the review

Establish what the change must achieve: acceptance criteria, constraints, and known decisions. Write them to a prompt file outside the repository together with the instructions below. Do not include the author's conclusions about quality.

```sh
node <skill-dir>/scripts/tto-agent.mjs review --cwd <repository> --prompt-file <file> --diff
```

- `--diff` appends all uncommitted changes, staged and unstaged, including untracked files that are not ignored. Add `--base <ref>` to include commits since the merge base.
- The diff is sent to the reviewer's provider. Check the list of untracked files first. Limit the scope with repeated `--path <pathspec>` options when unrelated or sensitive files are present.
- For a design proposal, omit `--diff` and put the full proposal in the prompt file.
- A Codex reviewer can read the repository in a read-only sandbox. A Claude reviewer has no tools and sees only the prompt, so include the surrounding code it needs.

While the review runs, the helper writes short progress lines to stderr, such as the session start, a Codex reviewer's commands, and the outcome. Stdout holds only the final JSON object, so capture the streams separately, in files outside the repository, and do not use `2>&1`. During a long review, relay the latest line and the elapsed time about every 60–90 seconds without interrupting it. A Claude reviewer has no tools, so silence between its start and end is normal. Pass `--quiet` (or `--no-progress`) to omit these lines. Redaction in them is best effort: before you relay a line, replace any remaining secret, token, credential, cookie, or signed URL with `[REDACTED]`, as the reporting rules require.

User and project settings, hooks, MCP servers, plugins, and Codex execpolicy rules are not loaded for `review`, so project instructions held there do not reach the reviewer. Limits remain: organization-managed settings and hooks still apply; a Codex reviewer can read files outside the repository that the user can read, and can use its built-in web search.

Include these instructions in the prompt:

```text
Review this change critically. Look for unmet requirements, incorrect behavior, regressions,
unsafe failure handling, and missing tests. Do not modify anything. Do not invent findings; an
empty list is valid. Return only JSON in this form:
{"findings":[{"id":"F1","severity":"critical|major|minor","file":"path or null","line":1,
"claim":"the defect","failure_condition":"concrete input or state","evidence":"code or requirement",
"confidence":"high|medium|low"}],"unverified":["what could not be checked"],"summary":"one sentence"}
Use null for line when no single line applies.
```

## Read the outcome

The helper prints one JSON object. Trust `ok` and the exit code, not the tone of `result`. On success, parse the findings from `result`. If `result` is not the requested JSON, keep the text verbatim and say so.

If `ok` is false, report `error.model`, `error.type`, and `error.message` verbatim. Do not retry with another model or substitute your own review for the missing one. `working_tree_changed` means that files changed during the review; report the paths and do not revert them. `treeUnchanged: null` means the directory is not a Git repository, so this was not checked. `verification_failed` means that the review ran but the tree could not be checked afterwards; `result` is preserved. Ignored files are never checked.

## Skeptical triage

A finding is a claim, not a fact. Check each one against the current code, requirements, and, where useful, a focused check. Assign one status:

- **confirmed**: evidence shows the failure condition can occur;
- **rejected**: evidence contradicts the claim; cite it;
- **unverified**: available evidence does not decide it.

Do not accept a finding because the reviewer sounds confident, or reject it because it is inconvenient. Return the findings with status and evidence to the caller. Do not fix them in this skill, and do not rerun the review to obtain approval.

## Reporting rules

These rules also bind a thin conductor such as Antigravity:

- Copy numbers, errors, statuses, model IDs, and file/line evidence exactly from the output.
- Exception for confidentiality: replace secrets, tokens, credentials, and signed URLs with `[REDACTED]` and say that you did. This applies to relayed errors and `raw` output too. Keep the surrounding numbers, errors, and statuses verbatim.
- Do not exaggerate, downplay, or speculate beyond the observed output. An empty findings list means that this reviewer reported none, not that the change is correct.
- Label every item that was not checked as **unverified**, including the reviewer's own `unverified` entries.
- Keep the reviewer's claims separate from your triage. Never claim that a review ran when it failed or was skipped.
