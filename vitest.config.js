import { configDefaults, defineConfig } from "vitest/config";

// Coverage include and thresholds are set by factory/checks.sh, not here.
export default defineConfig({
  test: {
    environment: "node",
    setupFiles: ["tests/setup.js"],
    exclude: [...configDefaults.exclude, "node_modules/**", ".worktrees/**", ".wrangler/**"],
    unstubGlobals: true,
  },
});
