import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

// Skills install one directory at a time, so each skill that uses these files carries a copy.
export const SHARED_SOURCE = "skills/orchestrate";
export const SHARED_TARGETS = ["skills/cross-review"];
export const SHARED_FILES = ["models.json", "scripts/tto-agent.mjs"];

if (import.meta.main) {
  const root = resolve(import.meta.dir, "..");
  for (const target of SHARED_TARGETS) for (const file of SHARED_FILES) {
    mkdirSync(dirname(resolve(root, target, file)), { recursive: true });
    copyFileSync(resolve(root, SHARED_SOURCE, file), resolve(root, target, file));
    console.log(`Synced ${target}/${file}`);
  }
}
