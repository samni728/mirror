export function inEmbeddedWorkbench(): boolean {
  return window.parent !== window && new URLSearchParams(window.location.search).get("embedded") === "1";
}

export function embeddedWorkbenchPath(path: string): string {
  if (!inEmbeddedWorkbench()) return path;
  const url = new URL(path, window.location.origin);
  url.searchParams.set("embedded", "1");
  return url.pathname + url.search;
}
