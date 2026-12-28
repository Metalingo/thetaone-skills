// Simulated checks: fake CLIs stand in for claude and codex. No model is called.
import { afterAll, beforeEach, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const base = realpathSync(mkdtempSync(join(tmpdir(), "tto-agent-test-")));
afterAll(() => rmSync(base, { recursive: true, force: true }));
let home: string, repo: string, bin: string, helper: string, count = 0;

// Defaults to the runtime of this test (Bun). Set TTO_TEST_RUNTIME to a node path to test under Node.
const runtime = process.env.TTO_TEST_RUNTIME ?? process.execPath;

const sh = (args: string[]) => expect(spawnSync("git", args, { cwd: repo }).status).toBe(0);
function fake(path: string, version: string, body = "") {
  mkdirSync(resolve(path, ".."), { recursive: true });
  writeFileSync(path, `#!/bin/sh\nif [ "$1" = --version ]; then echo "${version}"; exit 0; fi\n${body}\n`, { mode: 0o755 });
}
function run(args: string[], env: Record<string, string> = {}) {
  const out = spawnSync(runtime, [helper, ...args, "--cwd", repo], {
    encoding: "utf8", input: "", maxBuffer: 1 << 26, // Bun stops the helper when output exceeds the default.
    env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, ...env },
  });
  return { status: out.status, json: JSON.parse(out.stdout), stderr: out.stderr };
}
// Unless a session ID is given, the fake echoes the one that the helper assigned.
const claudeJson = (fields: object) => `id=; prev=; for a in "$@"; do [ "$prev" = --session-id ] && id=$a; prev=$a; done
cat >/dev/null; echo '${JSON.stringify({ type: "result", session_id: "ASSIGNED", ...fields })}' | sed "s/ASSIGNED/$id/"`;
// Emits stream-json lines, as the real CLI does with --output-format stream-json --verbose.
const claudeStream = (events: object[], result: object) => `${claudeJson(result).replace("cat >/dev/null; ", `cat >/dev/null; ${events.map(event => `echo '${JSON.stringify(event)}'; `).join("")}`)}`;
const toolUse = (name: string, input: object) => ({ type: "assistant", message: { content: [{ type: "text", text: "private prose" }, { type: "tool_use", name, input }] } });
const codexEvents = (...events: object[]) => `cat >/dev/null; ${events.map(event => `echo '${JSON.stringify(event)}'`).join("; ")}`;
const started = { type: "thread.started", thread_id: "t" };
const completed = { type: "turn.completed" };
const answer = (text: string, phase?: string) => ({ type: "item.completed", item: { type: "agent_message", text, phase } });
const config = (path: string, value: unknown) => {
  mkdirSync(resolve(path, ".."), { recursive: true });
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
};

beforeEach(() => {
  const root = join(base, String(count++));
  [home, repo, bin] = ["home", "repo", "bin"].map(name => join(root, name));
  for (const dir of [home, repo, bin]) mkdirSync(dir, { recursive: true });
  // Run from a copied skill directory, as a standalone installation does.
  cpSync(resolve(import.meta.dir, "../skills/cross-review"), join(root, "skill"), { recursive: true });
  helper = join(root, "skill/scripts/tto-agent.mjs");
  sh(["init", "-q"]);
  writeFileSync(join(repo, "a.txt"), "one\n");
  sh(["add", "."]);
  sh(["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "init"]);
});

test("each override layer beats the next", () => {
  const model = (args: string[] = [], env = {}) => run(["resolve", "worker", ...args], env).json.model;
  const bundled = model();
  config(join(home, ".config/tto/models.json"), { worker: { model: "user" } });
  expect(model()).toBe("user");
  config(join(repo, ".tto/models.json"), { worker: { model: "project" } });
  expect(model()).toBe("project");
  expect(model([], { TTO_WORKER_MODEL: "env" })).toBe("env");
  expect(model(["--model", "flag"], { TTO_WORKER_MODEL: "env" })).toBe("flag");
  expect(bundled).not.toBe("user");
});

test("configuration errors stop instead of falling through", () => {
  expect(run(["resolve", "worker", "--provider", "codex"]).status).toBe(2);
  expect(run(["resolve", "worker", "--provider", "other", "--model", "x"]).status).toBe(2);
  expect(run(["resolve", "worker", "--model", ""]).status).toBe(2);
  const empty = run(["resolve", "worker"], { TTO_WORKER_MODEL: "" });
  expect(empty.status).toBe(2);
  expect(empty.json).toMatchObject({ role: "worker", error: { type: "config_error", role: "worker", message: "TTO_WORKER_MODEL must be a non-empty string" } });
  expect(run(["resolve", "worker"], { TTO_WORKER_PROVIDER: "" }).status).toBe(2);
  expect(run(["discover", "--provider", "claude"], { TTO_CLAUDE_BIN: "" }).json.claude.error).toContain("TTO_CLAUDE_BIN must be");
  config(join(home, ".config/tto/models.json"), { worker: null });
  expect(run(["resolve", "worker"]).json.error.message).toContain('"worker" must be an object');
  expect(run(["resolve", "plan"]).status).toBe(0);
  config(join(home, ".config/tto/models.json"), "{broken");
  expect(run(["resolve", "worker"]).status).toBe(2);
});

test("discovery picks the highest semver and honors a forced path", () => {
  fake(join(bin, "claude"), "2.1.9");
  const bundle = (version: string) => join(home, `Library/Application Support/Claude/claude-code/${version}/x/claude.app/Contents/MacOS/claude`);
  fake(bundle("2.1.10-alpha.2"), "2.1.10-alpha.2");
  expect(run(["discover", "--provider", "claude"]).json.claude.selected.version).toBe("2.1.10-alpha.2");
  fake(bundle("2.1.10-alpha.10"), "2.1.10-alpha.10");
  expect(run(["discover", "--provider", "claude"]).json.claude.selected.version).toBe("2.1.10-alpha.10");
  fake(bundle("2.1.10"), "2.1.10");
  expect(run(["discover", "--provider", "claude"]).json.claude.selected.version).toBe("2.1.10");
  expect(run(["discover", "--provider", "claude"], { TTO_CLAUDE_BIN: join(bin, "claude") }).json.claude.selected.version).toBe("2.1.9");
  expect(run(["discover", "--provider", "claude"], { TTO_CLAUDE_BIN: join(bin, "missing") }).status).toBe(1);
});

test("is_error fails the run despite subtype success and exit code 0", () => {
  fake(join(bin, "claude"), "9.0.0", claudeJson({ subtype: "success", is_error: true, result: "API Error: 400 raw" }));
  const { status, json } = run(["worker", "--model", "claude-gone-1", "--prompt", "x"]);
  expect(status).toBe(1);
  expect(json.error).toMatchObject({ type: "cli_error", model: "claude-gone-1", message: "API Error: 400 raw" });
});

test("a nonzero exit, missing result, substituted model, or different session fails", () => {
  const id = "11111111-1111-4111-8111-111111111111";
  const good = { subtype: "success", is_error: false, result: "ok", session_id: id, modelUsage: { "claude-a-1": {} } };
  const args = ["worker", "--model", "claude-a-1", "--prompt", "x"];
  const attempt = (body: string, extra: string[] = []) => { fake(join(bin, "claude"), "9.0.0", body); return run([...args, ...extra]).json; };
  expect(attempt(claudeJson(good), ["--resume", id]).ok).toBe(true);
  expect(attempt(claudeJson(good) + "; exit 3").error.type).toBe("cli_error");
  expect(attempt("cat >/dev/null").error.type).toBe("no_result");
  expect(attempt(claudeJson({ ...good, modelUsage: { "claude-b-1": {} } })).error.type).toBe("model_mismatch");
  expect(attempt(claudeJson(good), ["--resume", id.replaceAll("1", "2")]).error.type).toBe("session_mismatch");
});

test("review sends tracked and untracked changes and fails if the tree changes", () => {
  writeFileSync(join(repo, "a.txt"), "two\n");
  writeFileSync(join(repo, "new file.txt"), "created\n");
  const events = codexEvents(started, answer("ok"), completed);
  const env = { TTO_CODEX_BIN: join(bin, "codex") };
  fake(join(bin, "codex"), "codex-cli 1.0.0", `cat > ${home}/prompt; ${events}`);
  const clean = run(["review", "--diff", "--prompt", "x"], env).json;
  expect(clean).toMatchObject({ ok: true, treeUnchanged: true, threadId: "t" });
  const prompt = spawnSync("cat", [join(home, "prompt")], { encoding: "utf8" }).stdout;
  expect(prompt).toContain("+two");
  expect(prompt).toContain("+created");
  fake(join(bin, "codex"), "codex-cli 1.0.0", `echo x > stray; ${events}`);
  expect(run(["review", "--diff", "--prompt", "x"], env).json.error.type).toBe("working_tree_changed");
});

test("plan reports untracked files but fails on tracked edits", () => {
  const ok = claudeJson({ is_error: false, result: "ok", modelUsage: { "claude-a-1": {} } });
  const plan = (body: string) => { fake(join(bin, "claude"), "9.0.0", `${ok}; ${body}`); return run(["plan", "--model", "claude-a-1", "--prompt", "x"]).json; };
  expect(plan("echo x > stray")).toMatchObject({ ok: true, treeUnchanged: false, changedPaths: ["stray"] });
  expect(plan("echo x > a.txt").error.type).toBe("working_tree_changed");
});

test("a model ID matches exactly or by dated revision only", () => {
  const reported = (name: string) => {
    fake(join(bin, "claude"), "9.0.0", claudeJson({ is_error: false, result: "ok", modelUsage: { [name]: {} } }));
    return run(["worker", "--model", "claude-a-1", "--prompt", "x"]).json;
  };
  expect(reported("claude-a-1").ok).toBe(true);
  expect(reported("claude-a-1-20261001").ok).toBe(true);
  for (const other of ["claude-a-10", "claude-a-1-5", "claude-a-1-mini"]) expect(reported(other).error.type).toBe("model_mismatch");
});

test("codex needs a final agent message", () => {
  const review = (...events: object[]) => {
    fake(join(bin, "codex"), "codex-cli 1.0.0", codexEvents(...events));
    return run(["review", "--prompt", "x"], { TTO_CODEX_BIN: join(bin, "codex") });
  };
  expect(review(started, answer("ok", "final_answer"), completed).json).toMatchObject({ ok: true, result: "ok" });
  for (const events of [[], [answer("  ")], [answer("working", "commentary")]]) {
    const { status, json } = review(started, ...events, completed);
    expect(status).toBe(1);
    expect(json).toMatchObject({ ok: false, result: null, error: { type: "no_result" } });
    expect(json.raw.stdout).toContain("turn.completed");
  }
});

test("persistent runs need the expected session ID", () => {
  const worker = (session_id: unknown) => {
    fake(join(bin, "claude"), "9.0.0", claudeJson({ is_error: false, result: "ok", modelUsage: { "claude-a-1": {} }, session_id }));
    return run(["worker", "--model", "claude-a-1", "--prompt", "x"]).json.error?.type;
  };
  expect(worker("ASSIGNED")).toBeUndefined();
  expect(worker(null)).toBe("session_missing");
  expect(worker("")).toBe("session_missing");
  expect(worker("other")).toBe("session_mismatch");
  fake(join(bin, "codex"), "codex-cli 1.0.0", codexEvents(answer("ok"), completed));
  const codex = run(["worker", "--provider", "codex", "--model", "m", "--prompt", "x"], { TTO_CODEX_BIN: join(bin, "codex") }).json;
  expect(codex.error).toMatchObject({ type: "session_missing", role: "worker", provider: "codex", model: "m" });
});

test("a failed snapshot after the run keeps the run output", () => {
  const ok = claudeJson({ is_error: false, result: "kept", modelUsage: { "claude-a-1": {} } });
  for (const damage of ["echo bad > .git/index", "mv .git gone"]) {
    fake(join(bin, "claude"), "9.0.0", `${ok}; ${damage}`);
    const { status, json } = run(["plan", "--model", "claude-a-1", "--prompt", "x"]);
    expect(status).toBe(1);
    expect(json).toMatchObject({ ok: false, result: "kept", exitCode: 0, treeUnchanged: null, error: { type: "verification_failed" } });
    if (damage.startsWith("echo")) spawnSync("git", ["read-tree", "--empty"], { cwd: repo }), rmSync(join(repo, ".git/index")), sh(["reset", "-q"]);
  }
});

test("a Git failure before the run stops plan and review without starting the CLI", () => {
  const marker = join(home, "cli-started");
  const ok = claudeJson({ is_error: false, result: "ok", modelUsage: { "claude-a-1": {} } });
  fake(join(bin, "claude"), "9.0.0", `touch ${marker}; ${ok}`);
  const attempt = (role: string, env = {}, extra: string[] = []) => run([role, "--provider", "claude", "--model", "claude-a-1", "--prompt", "x", ...extra], env);
  const failsClosed = (message: string, env = {}, roles = [["plan"], ["review"], ["review", "--diff"]]) => {
    for (const [role, ...extra] of roles) {
      const { status, json } = attempt(role, env, extra);
      expect(status).toBe(2);
      expect(json).toMatchObject({ ok: false, role, provider: "claude", model: "claude-a-1", error: { type: "config_error" } });
      expect(json.error.message).toContain(message);
    }
    expect(existsSync(marker)).toBe(false);
  };
  failsClosed("git rev-parse", { PATH: bin }); // Git is not installed; Bun and Node word this differently.
  writeFileSync(join(bin, "git"), "#!/bin/sh\necho 'fatal: detected dubious ownership in repository' >&2\nexit 128\n", { mode: 0o755 });
  failsClosed("dubious ownership");
  writeFileSync(join(bin, "git"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  failsClosed("failed", {}, [["plan"], ["review"]]);
  rmSync(join(bin, "git"));
  rmSync(join(repo, ".git"), { recursive: true });
  writeFileSync(join(repo, ".git"), "gitdir: /nonexistent\n"); // A broken worktree link.
  failsClosed("not a git repository: /nonexistent");
  rmSync(join(repo, ".git"));
  for (const role of ["plan", "review"]) expect(attempt(role).json).toMatchObject({ ok: true, treeUnchanged: null }); // A plain directory.
});

test("a HEAD failure stops the run, but a repository without commits works", () => {
  const marker = join(home, "cli-started");
  const ok = claudeJson({ is_error: false, result: "ok", modelUsage: { "claude-a-1": {} } });
  fake(join(bin, "claude"), "9.0.0", `touch ${marker}; ${ok}`);
  const attempt = (role: string) => run([role, "--provider", "claude", "--model", "claude-a-1", "--prompt", "x"]);
  const failsClosed = (message: string) => {
    for (const role of ["plan", "review"]) {
      const { status, json } = attempt(role);
      expect(status).toBe(2);
      expect(json).toMatchObject({ ok: false, role, error: { type: "config_error" } });
      expect(json.error.message).toContain(message);
    }
    expect(existsSync(marker)).toBe(false);
  };
  // Fail one Git subcommand at a time and pass the others to the real Git.
  for (const [pattern, message] of [["*' rev-parse HEAD '", "git rev-parse HEAD failed: fatal: stub"], ["*' diff '*", "fatal: stub"], ["*' status '*", "fatal: stub"]]) {
    writeFileSync(join(bin, "git"), `#!/bin/sh\ncase " $* " in ${pattern}) echo "fatal: stub" >&2; exit 128;; esac\nexec /usr/bin/git "$@"\n`, { mode: 0o755 });
    failsClosed(message);
  }
  rmSync(join(bin, "git"));
  const ref = join(repo, ".git", spawnSync("git", ["symbolic-ref", "HEAD"], { cwd: repo, encoding: "utf8" }).stdout.trim());
  writeFileSync(ref, "garbage\n"); // Git words this like a branch without commits.
  failsClosed("ambiguous argument 'HEAD'");

  rmSync(join(repo, ".git"), { recursive: true });
  sh(["init", "-q"]);
  for (const role of ["plan", "review"]) expect(attempt(role).json).toMatchObject({ ok: true, treeUnchanged: true, changedPaths: [] });
  // The first commit during a run is still a change to HEAD.
  fake(join(bin, "claude"), "9.0.0", `${ok}; git add a.txt; git -c user.name=t -c user.email=t@example.com -c commit.gpgsign=false commit -qm first`);
  expect(attempt("plan").json.error).toMatchObject({ type: "working_tree_changed", message: expect.stringContaining("HEAD") });
}, 20_000);

test("errors after resolution name the role, provider, and model", () => {
  const { status, json } = run(["worker", "--model", "claude-a-1", "--prompt", "x"], { TTO_CLAUDE_BIN: join(bin, "missing") });
  expect(status).toBe(2);
  const context = { role: "worker", provider: "claude", model: "claude-a-1" };
  expect(json).toMatchObject({ ok: false, ...context, error: { type: "config_error", ...context } });
});

// The descendant ignores SIGTERM and holds the output pipe, so only a group SIGKILL ends the run.
const stubborn = () => `sh -c 'trap "" TERM; echo $$ > ${home}/pid; while :; do sleep 1; done' &\nwait`;
const descendantAlive = () => {
  try { process.kill(Number(readFileSync(join(home, "pid"), "utf8")), 0); return true; } catch { return false; }
};

test("a timeout stops the whole process group", () => {
  fake(join(bin, "claude"), "9.0.0", stubborn());
  const { status, json } = run(["worker", "--timeout", "1", "--prompt", "x"]);
  expect(status).toBe(1);
  expect(json.error.type).toBe("timeout");
  expect(descendantAlive()).toBe(false);
}, 20_000);

test("cancelling the helper stops the whole process group", async () => {
  fake(join(bin, "claude"), "9.0.0", stubborn());
  const child = spawn(runtime, [helper, "worker", "--prompt", "x", "--cwd", repo], { env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` }, stdio: ["ignore", "pipe", "inherit"] });
  let output = "";
  child.stdout.on("data", chunk => { output += chunk; });
  const closed = new Promise(done => child.on("close", done));
  while (!existsSync(join(home, "pid"))) await Bun.sleep(50);
  expect(descendantAlive()).toBe(true);
  child.kill("SIGTERM");
  await closed;
  expect(JSON.parse(output).error.type).toBe("cancelled");
  expect(descendantAlive()).toBe(false);
}, 20_000);

test("Claude stream-json gives progress on stderr and one JSON object on stdout", () => {
  const init = { type: "system", subtype: "init", session_id: "12345678-aaaa" };
  const events = [
    init,
    toolUse("Read", { file_path: join(repo, "a.txt") }),
    { type: "user", message: { content: [{ type: "tool_result", content: "file contents" }] } },
    toolUse("Bash", { command: `API_TOKEN=hunter2 curl -H "Authorization: Bearer abcdefghijkl" https://u:pw@host/ ${"y".repeat(200)}` }),
    toolUse("Bash", { command: "cat > b.txt <<EOF\\nheredoc body\\nEOF" }),
    toolUse("mcp__linear__create", { description: "issue text", file_path: "issue path" }),
    init,
  ];
  const good = { is_error: false, result: "ok", modelUsage: { "claude-a-1": {} } };
  const worker = (result: object, extra: string[] = []) => {
    fake(join(bin, "claude"), "9.0.0", `echo "$@" > ${home}/args; ${claudeStream(events, result)}`);
    return run(["worker", "--model", "claude-a-1", "--prompt", "x", ...extra]);
  };
  const { json, stderr } = worker(good);
  expect(readFileSync(join(home, "args"), "utf8")).toContain("--output-format stream-json --verbose");
  expect(json).toMatchObject({ ok: true, result: "ok", sessionId: json.assignedSessionId, reportedModels: ["claude-a-1"] });
  expect(JSON.parse(json.raw.stdout)).toMatchObject({ type: "result", result: "ok" });
  const lines = stderr.trimEnd().split("\n");
  for (const line of lines) expect(line).toMatch(/^\[\d\d:\d\d:\d\d\] worker\(claude-a-1\) /);
  const texts = lines.map(line => line.slice("[00:00:00] worker(claude-a-1) ".length));
  expect(texts).toHaveLength(6); // The repeated init event adds no line.
  expect(texts.slice(0, 2)).toEqual(["started (session 12345678)", "Read a.txt"]);
  expect(texts[2]).toStartWith("Bash: API_TOKEN=[REDACTED] curl");
  expect(texts[2].length).toBeLessThanOrEqual(106);
  expect(texts.slice(3, 5)).toEqual(["Bash: cat > b.txt <<EOF …", "mcp__linear__create"]);
  expect(texts[5]).toMatch(/^done \(exit 0, \d+\.\ds\)$/);
  for (const hidden of ["hunter2", "abcdefghijkl", "pw@", "heredoc body", "file contents", "issue", "private prose"]) expect(stderr).not.toContain(hidden);

  const failed = worker({ ...good, subtype: "success", is_error: true, result: "API Error: 400 raw" });
  expect(failed.status).toBe(1);
  expect(failed.json.error).toMatchObject({ type: "cli_error", message: "API Error: 400 raw" });
  expect(failed.stderr).toContain("failed (cli_error, exit 0, ");
  expect(worker({ ...good, modelUsage: { "claude-b-1": {} } }).json.error.type).toBe("model_mismatch");
  expect(worker({ ...good, session_id: "other" }).json.error.type).toBe("session_mismatch");
  expect(worker({ ...good, session_id: null }).json.error.type).toBe("session_missing");
  for (const flag of ["--quiet", "--no-progress"]) {
    const quiet = worker(good, [flag]);
    expect(quiet.json.ok).toBe(true);
    expect(quiet.stderr).toBe("");
  }
});

test("a Claude stream without a result fails without repeating the events", () => {
  const events = [{ type: "system", subtype: "init", session_id: "s" }, toolUse("Read", { file_path: "a.txt" })];
  for (const stream of [events, events.slice(0, 1)]) { // A lone init event is not a result either.
    fake(join(bin, "claude"), "9.0.0", codexEvents(...stream));
    const { status, json } = run(["worker", "--model", "claude-a-1", "--prompt", "x"]);
    expect(status).toBe(1);
    expect(json).toMatchObject({ error: { type: "no_result", message: "The CLI returned no result" }, raw: { stdout: "" } });
  }
});

test("a JSON array from Claude is still accepted", () => {
  const events = [{ type: "system", subtype: "init" }, { type: "result", is_error: false, result: "ok", modelUsage: { "claude-a-1": {} } }];
  fake(join(bin, "claude"), "9.0.0", `cat >/dev/null; echo '${JSON.stringify(events)}'`);
  expect(run(["review", "--provider", "claude", "--model", "claude-a-1", "--prompt", "x"]).json).toMatchObject({ ok: true, result: "ok" });
});

test("Codex events give progress on stderr and one JSON object on stdout", () => {
  const item = (type: string, fields: object) => ({ type, item: fields });
  const env = { TTO_CODEX_BIN: join(bin, "codex") };
  const args = ["review", "--provider", "codex", "--model", "m", "--prompt", "x"];
  fake(join(bin, "codex"), "codex-cli 1.0.0", codexEvents(
    { type: "thread.started", thread_id: "abcdef12-3456" },
    item("item.started", { type: "command_execution", command: '/bin/zsh -lc "bun run test"' }),
    item("item.completed", { type: "command_execution", command: "bun run test", exit_code: 2, aggregated_output: "secret output" }),
    item("item.completed", { type: "file_change", status: "completed", changes: [{ kind: "update", path: join(repo, "a.txt") }] }),
    answer("the answer"), completed,
  ));
  const { json, stderr } = run(args, env);
  expect(json).toMatchObject({ ok: true, result: "the answer", threadId: "abcdef12-3456" });
  const texts = stderr.trimEnd().split("\n").map(line => line.replace(/^\[\d\d:\d\d:\d\d\] review\(m\) /, ""));
  expect(texts.slice(0, -1)).toEqual([
    "started (thread abcdef12)", "Command: bun run test", "Command failed (exit 2): bun run test", "File change: update a.txt", "turn completed",
  ]);
  expect(texts.at(-1)).toMatch(/^done \(exit 0, /);
  expect(run([...args, "--quiet"], env)).toMatchObject({ stderr: "", json: { ok: true } });
});

test("progress arrives during the run, and a closed stderr does not end it", async () => {
  const gate = join(home, "gate");
  const wait = `while [ ! -e ${gate} ]; do sleep 0.05; done`;
  // The first line reaches the helper in two writes.
  fake(join(bin, "codex"), "codex-cli 1.0.0", `cat >/dev/null; printf '{"type":"thread.started",'; sleep 0.1; echo '"thread_id":"t"}'; ${wait}; ${codexEvents(answer("ok"), completed)}`);
  const child = spawn(runtime, [helper, "review", "--provider", "codex", "--model", "m", "--prompt", "x", "--cwd", repo], {
    env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, TTO_CODEX_BIN: join(bin, "codex") }, stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", chunk => { output += chunk; });
  const closed = new Promise(done => child.on("close", done));
  const first = await new Promise<string>(done => child.stderr.once("data", chunk => done(String(chunk))));
  expect(first).toContain("started (thread t)");
  expect(output).toBe("");
  child.stderr.destroy();
  writeFileSync(gate, "");
  expect(await closed).toBe(0);
  expect(JSON.parse(output)).toMatchObject({ ok: true, result: "ok" });
}, 20_000);

test("progress lines redact whole cookie headers and omit free-form text", () => {
  const commands = [
    ['curl -H "Cookie: sid=aaa1; auth=bbb2" https://host/', 'curl -H "Cookie: [REDACTED]" https://host/'],
    ['curl -H "Set-Cookie: sid=aaa1; Path=/; auth=bbb2" x', 'curl -H "Set-Cookie: [REDACTED]" x'],
    ['curl -H "Cookie: sid=\\"aaa1\\"; auth=bbb2" x', 'curl -H "Cookie: [REDACTED]" x'],
    ["Cookie: sid=aaa1; auth=bbb2", "Cookie: [REDACTED]"],
    ["cookie=sid=aaa1; auth=bbb2", "cookie= [REDACTED]"],
    ['curl -b "sid=aaa1; auth=bbb2" x', "curl -b [REDACTED] x"],
    ['curl --cookie "sid=aaa1; auth=bbb2" x', "curl --cookie [REDACTED] x"],
    ["git checkout -b feature", "git checkout -b feature"],
  ];
  const lines = [
    ...commands.map(([command]) => toolUse("Bash", { command })),
    toolUse("Grep", { pattern: "private query", path: join(repo, "src") }),
    toolUse("WebSearch", { query: "private query" }),
    toolUse("Agent", { description: "private task", prompt: "private prompt" }),
  ].map(event => JSON.stringify(event)).join("\n");
  writeFileSync(join(home, "events"), `${lines}\n`);
  fake(join(bin, "claude"), "9.0.0", `cat ${home}/events; ${claudeJson({ is_error: false, result: "ok", modelUsage: { "claude-a-1": {} } })}`);
  const { json, stderr } = run(["worker", "--model", "claude-a-1", "--prompt", "x"]);
  expect(json.ok).toBe(true);
  const texts = stderr.trimEnd().split("\n").map(line => line.slice("[00:00:00] worker(claude-a-1) ".length));
  expect(texts.slice(0, -1)).toEqual([...commands.map(([, shown]) => `Bash: ${shown}`), "Grep src", "WebSearch", "Agent"]);
  for (const hidden of ["aaa1", "bbb2", "private"]) expect(stderr).not.toContain(hidden);
});

test("Claude output is reduced to the result, or to a bounded tail without one", () => {
  const args = ["review", "--provider", "claude", "--model", "claude-a-1", "--prompt", "x"];
  // An event line of 2 MB is too long for progress, but must not disturb the lines after it.
  writeFileSync(join(home, "events"), [toolUse("Write", { file_path: "big", content: "z".repeat(2_000_000) }), toolUse("Read", { file_path: "a.txt" })].map(event => `${JSON.stringify(event)}\n`).join(""));
  const long = "é".repeat(1_500_000);
  writeFileSync(join(home, "result"), JSON.stringify({ type: "result", is_error: false, result: long, modelUsage: { "claude-a-1": {} } }));
  // The result line is long, holds multibyte characters, and has no newline at the end.
  fake(join(bin, "claude"), "9.0.0", `cat >/dev/null; cat ${home}/events ${home}/result`);
  const good = run(args);
  expect(good.json.error).toBeNull();
  expect(good.json.result === long).toBe(true);
  expect(good.json.raw.stdout).not.toContain("tool_use");
  expect(good.stderr).toContain("Read a.txt");
  expect(good.stderr).not.toContain("big");

  writeFileSync(join(home, "noise"), `${"plain text\n".repeat(20_000)}last words`);
  fake(join(bin, "claude"), "9.0.0", `cat >/dev/null; cat ${home}/events ${home}/noise`);
  const { json } = run(args);
  expect(json.error.type).toBe("no_result");
  expect(json.raw.stdout).toEndWith("last words");
  expect(json.raw.stdout.length).toBe(64 * 1024);
  expect(json.raw.stdout).not.toContain("tool_use");

  // Indented JSON spans several lines, so no single line of it is an event.
  const pretty = JSON.stringify({ is_error: false, result: "ok", modelUsage: { "claude-a-1": {} } }, null, 2);
  fake(join(bin, "claude"), "9.0.0", `cat >/dev/null; echo '${pretty}'`);
  expect(run(args).json).toMatchObject({ ok: true, result: "ok" });
});

test("a final event without a newline still gives a progress line", () => {
  fake(join(bin, "codex"), "codex-cli 1.0.0", `${codexEvents(started, answer("ok"))}; printf %s '${JSON.stringify(completed)}'`);
  const { json, stderr } = run(["review", "--provider", "codex", "--model", "m", "--prompt", "x"], { TTO_CODEX_BIN: join(bin, "codex") });
  expect(json.ok).toBe(true);
  expect(stderr).toMatch(/review\(m\) turn completed\n.*review\(m\) done /);
});

test("an unread stderr skips progress lines and does not block the result", async () => {
  const total = 20_000;
  const event = JSON.stringify({ type: "item.started", item: { type: "command_execution", command: "x".repeat(90) } });
  writeFileSync(join(home, "events"), [JSON.stringify(started), ...Array(total).fill(event), JSON.stringify(answer("ok")), JSON.stringify(completed), ""].join("\n"));
  fake(join(bin, "codex"), "codex-cli 1.0.0", `cat >/dev/null; cat ${home}/events`);
  // A shell pipe, because Bun reads the stderr of its own children even when the test does not.
  const [out, gate, progress] = ["out", "gate", "progress"].map(name => join(home, name));
  const script = `"$@" 2>&1 >${out} | { while [ ! -e ${gate} ]; do sleep 0.05; done; cat >${progress}; }`;
  const child = spawn("/bin/sh", ["-c", script, "sh", runtime, helper, "review", "--provider", "codex", "--model", "m", "--prompt", "x", "--cwd", repo], {
    env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, TTO_CODEX_BIN: join(bin, "codex") }, stdio: "ignore",
  });
  const closed = new Promise(done => child.on("close", done));
  const result = () => { try { return JSON.parse(readFileSync(out, "utf8")); } catch { return null; } };
  const deadline = Date.now() + 10_000;
  while (!result() && Date.now() < deadline) await Bun.sleep(50);
  const early = result(); // Nothing has read stderr yet.
  writeFileSync(gate, "");
  await closed;
  expect(early).toMatchObject({ ok: true, result: "ok" });
  const lines = readFileSync(progress, "utf8").trimEnd().split("\n");
  expect(lines.length).toBeLessThan(total);
  expect(lines.at(-1)).toContain("done (exit 0, "); // The outcome is written even when lines were skipped.
}, 20_000);
