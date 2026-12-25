import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { ESLint } from "eslint";
import { getFileInfo } from "prettier";
import { ROOT } from "../src/app.ts";

const OWN_FILE = path.join(ROOT, "src", "app.ts");
const WORKTREES = path.join(ROOT, ".claude", "worktrees");
const WORKTREE_FILES = [
  path.join(WORKTREES, "12-example", "src", "app.ts"),
  path.join(WORKTREES, "group", "12-example", "src", "app.ts"),
];

// These also run inside a worktree, where ROOT itself is under another checkout's
// .claude/worktrees, so the own-file checks prove a worktree isn't ignored as a whole.

test("ESLint checks this checkout's files but not its worktrees'", async () => {
  const eslint = new ESLint({ cwd: ROOT });
  assert.equal(await eslint.isPathIgnored(OWN_FILE), false);
  for (const file of WORKTREE_FILES) assert.equal(await eslint.isPathIgnored(file), true, file);
});

test("Prettier checks this checkout's files but not its worktrees'", async () => {
  const ignored = async (file: string) =>
    (await getFileInfo(file, { ignorePath: path.join(ROOT, ".prettierignore") })).ignored;
  assert.equal(await ignored(OWN_FILE), false);
  for (const file of WORKTREE_FILES) assert.equal(await ignored(file), true, file);
});
