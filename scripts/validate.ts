import { readdirSync, readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { SHARED_FILES, SHARED_SOURCE, SHARED_TARGETS } from "./sync.ts";

const root = resolve(import.meta.dir, "..");
const dirs = readdirSync(resolve(root, "skills"), { withFileTypes: true }).filter(d => d.isDirectory());
const names = new Set<string>();
let errors = 0;
for (const dir of dirs) {
  const path = resolve(root, "skills", dir.name, "SKILL.md");
  try {
    const source = readFileSync(path, "utf8");
    const match = source.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]+)$/);
    if (!match) throw new Error("Missing frontmatter or body");
    const meta = Bun.YAML.parse(match[1]) as Record<string, unknown>;
    if (meta.name !== dir.name || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(dir.name) || dir.name.length > 64) throw new Error("Invalid skill name");
    if (names.has(dir.name)) throw new Error("Duplicate skill name");
    names.add(dir.name);
    if (typeof meta.description !== "string" || !meta.description.trim() || meta.description.length > 1024) throw new Error("Invalid description");
    for (const link of match[2].matchAll(/\]\(([^)]+)\)/g)) {
      if (!/^(?:[a-z]+:|#)/i.test(link[1]) && !existsSync(resolve(root, "skills", dir.name, link[1].split("#")[0]))) throw new Error(`Broken local link: ${link[1]}`);
    }
    const agent = Bun.YAML.parse(readFileSync(resolve(root, "skills", dir.name, "agents/openai.yaml"), "utf8")) as { interface?: Record<string, unknown> };
    if (agent?.interface?.display_name !== `tto-${dir.name}` || !agent.interface.short_description) throw new Error("Invalid agents/openai.yaml");
    if (existsSync(resolve(root, "skills", dir.name, "models.json")) && /\b(?:claude-(?:[a-z]+-)?\d|gpt-\d)/i.test(source)) throw new Error("Model ID in SKILL.md; use a role name");
    console.log(`PASS ${dir.name} (${match[2].trim().split(/\s+/).length} words)`);
  } catch (error) {
    errors++;
    console.error(`FAIL ${dir.name}: ${error instanceof Error ? error.message : error}`);
  }
}
try {
  const models = JSON.parse(readFileSync(resolve(root, SHARED_SOURCE, "models.json"), "utf8"));
  if (Object.keys(models).sort().join() !== "plan,review,worker") throw new Error("models.json must define plan, worker, and review");
  for (const [role, entry] of Object.entries(models) as [string, Record<string, unknown>][]) {
    if (!["claude", "codex"].includes(entry.provider as string) || typeof entry.model !== "string" || !entry.model.trim()) throw new Error(`models.json: invalid ${role}`);
  }
  for (const target of SHARED_TARGETS) for (const file of SHARED_FILES) {
    if (!readFileSync(resolve(root, SHARED_SOURCE, file)).equals(readFileSync(resolve(root, target, file)))) throw new Error(`${target}/${file} differs from ${SHARED_SOURCE}/${file}; run bun run sync`);
  }
  console.log("PASS shared files");
} catch (error) {
  errors++;
  console.error(`FAIL shared files: ${error instanceof Error ? error.message : error}`);
}
if (!dirs.length) { console.error("No skills found"); errors++; }
console.log(`${dirs.length} skills checked; ${errors} errors`);
process.exitCode = errors ? 1 : 0;
