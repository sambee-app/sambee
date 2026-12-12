export function dispatchCompanionUri(uri: string): void {
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    throw new Error("Sambee Companion did not provide a valid launch URI.");
  }
  if (parsed.protocol !== "sambee:" || parsed.hostname !== "open") {
    throw new Error("Sambee Companion did not provide a valid launch URI.");
  }

  const link = document.createElement("a");
  link.href = uri;
  link.hidden = true;
  link.rel = "noopener noreferrer";
  document.body.append(link);
  try {
    link.click();
  } finally {
    link.remove();
  }
}
