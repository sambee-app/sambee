import { isApiError } from "../types";

export function isCompanionTimeoutError(error: unknown): boolean {
  return isApiError(error) && "code" in error && (error.code === "ECONNABORTED" || error.code === "ETIMEDOUT");
}
