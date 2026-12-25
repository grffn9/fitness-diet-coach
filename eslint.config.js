import js from "@eslint/js";
import tseslint from "typescript-eslint";

/** The browser globals public/app.js uses, without adding the globals package. */
const browser = Object.fromEntries(
  [
    "document",
    "window",
    "fetch",
    "alert",
    "localStorage",
    "URL",
    "Node",
    "FileReader",
    "setInterval",
    "clearInterval",
    "console",
  ].map((name) => [name, "readonly"]),
);

export default tseslint.config(
  { ignores: ["node_modules", "data", "android", "ios", ".claude/worktrees"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  { files: ["public/**/*.js"], languageOptions: { globals: browser } },
);
