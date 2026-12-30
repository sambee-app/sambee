import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const FRONTEND_DIRECTORY = fileURLToPath(new URL("../", import.meta.url));

/** Runs the Playwright tests in the frontend directory and returns the exit code. `label` names the run in the error message. */
export function runPlaywright(label, args, env) {
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("../node_modules/@playwright/test/cli.js", import.meta.url)), "test", ...args],
    { cwd: FRONTEND_DIRECTORY, stdio: "inherit", env: { ...process.env, ...env } }
  );
  if (result.error) console.error(`Could not start ${label}: ${result.error.message}`);
  return result.status ?? 1;
}
