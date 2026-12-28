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
    encoding: "utf8", input: "",
    env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, ...env },
  });
  return { status: out.status, json: JSON.parse(out.stdout) };
}
// Unless a session ID is given, the fake echoes the one that the helper assigned.
const claudeJson = (fields: object) => `id=; prev=; for a in "$@"; do [ "$prev" = --session-id ] && id=$a; prev=$a; done
cat >/dev/null; echo '${JSON.stringify({ type: "result", session_id: "ASSIGNED", ...fields })}' | sed "s/ASSIGNED/$id/"`;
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
