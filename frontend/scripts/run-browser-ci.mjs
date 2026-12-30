import { runPlaywright } from "./run-playwright.mjs";

for (const mode of ["production", "development"]) {
  const status = runPlaywright(`${mode} browser contracts`, process.argv.slice(2), {
    SAMBEE_E2E_CI: "1",
    SAMBEE_E2E_PRODUCTION: mode === "production" ? "1" : "0",
    SAMBEE_E2E_DEVELOPMENT: mode === "development" ? "1" : "0",
  });
  if (status !== 0) {
    process.exitCode = status;
    break;
  }
}
