const enabled = process.env["SOLIDMD_WORKSPACE_WATCH_TRACE"] === "1";
let remaining = 48;

export function traceWorkspaceWatch(stage: string, event?: string, file?: string): void {
  if (!enabled || remaining === 0) return;
  const fixture = file === undefined ? undefined
    : ["created.md", "dirty.md", "another.md", "clean.md"].includes(file) ? file : "other";
  remaining -= 1;
  console.error("[workspace-watch]", JSON.stringify({ stage, event, fixture }));
}
