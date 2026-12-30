import { promises as fs, watch, type FSWatcher } from "node:fs";
import path from "node:path";

import { serviceError, toServiceError } from "../../shared/ipc/result";
import type { WorkspaceChangeMessage, WorkspaceEntry } from "../../shared/ipc/workspace";
import { checkWorkspacePath } from "../../shared/workspace/workspacePath";
import type { IoGrantTable } from "../grants";

import { traceWorkspaceWatch } from "./workspaceWatchTrace";

type ChangeSink = (windowId: number, change: WorkspaceChangeMessage) => void;
type LinkFile = (source: string, target: string) => Promise<void>;
type UnlinkFile = (filePath: string) => Promise<void>;
type RemoveFile = (filePath: string) => Promise<void>;

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function visibleEntry(entry: { isDirectory(): boolean; isFile(): boolean; name: string }): boolean {
  if (entry.name.startsWith(".")) return false;
  if (entry.isDirectory()) return entry.name !== "node_modules";
  return entry.isFile() && entry.name.toLowerCase().endsWith(".md");
}

function compareEntries(left: WorkspaceEntry, right: WorkspaceEntry): number {
  if (left.kind !== right.kind) return left.kind === "folder" ? -1 : 1;
  return left.name.toLowerCase().localeCompare(right.name.toLowerCase(), "en");
}

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error &&
    typeof error.code === "string" ? error.code : undefined;
}

interface GrantFiles {
  readonly known: Set<string>;
  readonly listingDeletes: Set<Set<string>>;
}

export class IoWorkspaceService {
  private readonly knownFiles = new Map<string, GrantFiles>();
  private readonly watchers = new Map<string, FSWatcher>();
  private changeSink: ChangeSink = () => undefined;

  constructor(
    private readonly grants: IoGrantTable,
    private readonly linkFile: LinkFile = fs.link,
    private readonly unlinkFile: UnlinkFile = fs.unlink,
    private readonly removeFile: RemoveFile = (filePath) => fs.rm(filePath, { force: true }),
  ) {}

  setChangeSink(sink: ChangeSink): void {
    this.changeSink = sink;
  }

  watchRoot(windowId: number, grant: string): void {
    const root = this.grants.resolve(windowId, grant, "root");
    this.startWatching(windowId, grant, root);
  }

  async listChildren(
    windowId: number,
    grant: string,
    relativePath: string,
  ): Promise<readonly WorkspaceEntry[]> {
    const root = this.grants.resolve(windowId, grant, "root");
    this.startWatching(windowId, grant, root);
    const directory = await this.resolve(root, relativePath);
    if (this.grants.resolve(windowId, grant, "root") !== root) {
      throw serviceError("BAD_REQUEST", "request.invalid");
    }
    const key = `${windowId}:${grant}`;
    const files = this.filesForGrant(key);
    const deletedDuringRead = new Set<string>();
    files.listingDeletes.add(deletedDuringRead);
    try {
      const entries = await fs.readdir(directory, { withFileTypes: true });
      const visible = entries.filter(visibleEntry).map((entry): WorkspaceEntry => ({
        name: entry.name,
        kind: entry.isDirectory() ? "folder" : "file",
      })).sort(compareEntries);
      if (this.knownFiles.get(key) === files && this.rootIsActive(windowId, grant, root)) {
        const deletedPaths = [...deletedDuringRead];
        for (const entry of visible) {
          if (entry.kind !== "file") continue;
          const candidate = path.resolve(root, relativePath, entry.name);
          if (!deletedPaths.some((deleted) => isInside(deleted, candidate))) {
            files.known.add(candidate);
          }
        }
      }
      return visible;
    } finally {
      files.listingDeletes.delete(deletedDuringRead);
    }
  }

  async resolveFile(windowId: number, grant: string, relativePath: string): Promise<string> {
    const root = this.grants.resolve(windowId, grant, "root");
    return this.resolveMarkdownFile(root, relativePath);
  }

  async createFile(windowId: number, grant: string, relativePath: string): Promise<void> {
    const candidate = await this.newFilePath(windowId, grant, relativePath);
    try {
      const file = await fs.open(candidate, "wx");
      await file.close();
    } catch (error) {
      throw toServiceError(error, { file: path.basename(relativePath) });
    }
  }

  async renameFile(
    windowId: number,
    grant: string,
    relativePath: string,
    newPath: string,
  ): Promise<void> {
    const root = this.grants.resolve(windowId, grant, "root");
    const source = await this.resolveMarkdownFile(root, relativePath);
    const target = await this.newFilePath(windowId, grant, newPath);
    try {
      await this.linkFile(source, target);
      await this.unlinkFile(source);
    } catch (error) {
      if (errorCode(error) === "EEXIST") {
        throw serviceError("CONFLICT", "file.nameConflict", {
          file: path.basename(relativePath),
          target: path.basename(newPath),
        });
      }
      if (!(await this.rollbackLink(source, target))) return;
      throw toServiceError(error, { file: path.basename(relativePath) });
    }
  }

  async deleteFile(windowId: number, grant: string, relativePath: string): Promise<void> {
    const root = this.grants.resolve(windowId, grant, "root");
    const filePath = await this.resolveMarkdownFile(root, relativePath);
    try {
      await this.unlinkFile(filePath);
    } catch (error) {
      throw toServiceError(error, { file: path.basename(relativePath) });
    }
  }

  revokeWindow(windowId: number): void {
    for (const key of this.knownFiles.keys()) {
      if (key.startsWith(`${windowId}:`)) this.knownFiles.delete(key);
    }
    for (const [key, watcher] of this.watchers) {
      if (key.startsWith(`${windowId}:`)) {
        watcher.close();
        this.watchers.delete(key);
      }
    }
  }

  revokeRoot(windowId: number, grant: string): void {
    const key = `${windowId}:${grant}`;
    this.knownFiles.delete(key);
    this.watchers.get(key)?.close();
    this.watchers.delete(key);
  }

  private async rollbackLink(source: string, target: string): Promise<boolean> {
    try {
      await fs.lstat(source);
    } catch {
      return false;
    }
    try {
      await this.unlinkFile(target);
    } catch {
      await this.removeFile(target);
    }
    return true;
  }

  private async newFilePath(
    windowId: number,
    grant: string,
    relativePath: string,
  ): Promise<string> {
    const checked = checkWorkspacePath(relativePath);
    if (!checked.ok || !relativePath.toLowerCase().endsWith(".md")) {
      throw serviceError("BAD_REQUEST", "request.invalid");
    }
    const root = this.grants.resolve(windowId, grant, "root");
    const candidate = path.resolve(root, ...checked.segments);
    const parent = await fs.realpath(path.dirname(candidate));
    if (!isInside(root, parent)) {
      throw serviceError("BAD_REQUEST", "request.invalid");
    }
    return candidate;
  }

  private async resolveMarkdownFile(root: string, relativePath: string): Promise<string> {
    const checked = checkWorkspacePath(relativePath);
    if (!checked.ok || !relativePath.toLowerCase().endsWith(".md")) {
      throw serviceError("BAD_REQUEST", "request.invalid");
    }
    try {
      const filePath = await this.resolve(root, checked.segments.join("/"));
      if (!(await fs.stat(filePath)).isFile()) {
        throw serviceError("NOT_FOUND", "file.notFound", {
          file: path.basename(relativePath),
        });
      }
      return filePath;
    } catch (error) {
      throw toServiceError(error, { file: path.basename(relativePath) });
    }
  }

  private async resolve(root: string, relativePath: string): Promise<string> {
    const checked = relativePath === "" ? { ok: true as const, segments: [] } :
      checkWorkspacePath(relativePath);
    if (!checked.ok) throw serviceError("BAD_REQUEST", "request.invalid");
    const candidate = path.resolve(root, ...checked.segments);
    const canonical = await fs.realpath(candidate);
    if (!isInside(root, canonical)) throw serviceError("BAD_REQUEST", "request.invalid");
    return canonical;
  }

  private startWatching(
    windowId: number,
    grant: string,
    root: string,
    allowRetry = true,
  ): void {
    const key = `${windowId}:${grant}`;
    if (this.watchers.has(key)) return;
    try {
      const watcher = watch(root, { encoding: "utf8", recursive: true }, (event, file) => {
        traceWorkspaceWatch("raw", event, file ?? undefined);
        if (typeof file === "string") void this.inspectChange(windowId, grant, root, event, file);
      });
      watcher.on("error", () => {
        traceWorkspaceWatch("watch-error");
        watcher.close();
        this.watchers.delete(key);
        if (allowRetry) queueMicrotask(() => this.retryWatch(windowId, grant, root));
      });
      this.watchers.set(key, watcher);
      traceWorkspaceWatch("watch-registered");
    } catch {
      traceWorkspaceWatch("watch-registration-error");
      this.watchers.delete(key);
      if (allowRetry) queueMicrotask(() => this.retryWatch(windowId, grant, root));
    }
  }

  private retryWatch(windowId: number, grant: string, root: string): void {
    try {
      if (this.grants.resolve(windowId, grant, "root") === root) {
        this.startWatching(windowId, grant, root, false);
      }
    } catch {
      // The grant was revoked while the retry was queued.
    }
  }

  private rootIsActive(windowId: number, grant: string, root: string): boolean {
    try {
      return this.grants.resolve(windowId, grant, "root") === root;
    } catch {
      return false;
    }
  }

  private filesForGrant(key: string): GrantFiles {
    let files = this.knownFiles.get(key);
    if (files === undefined) {
      files = { known: new Set(), listingDeletes: new Set() };
      this.knownFiles.set(key, files);
    }
    return files;
  }

  private async inspectChange(
    windowId: number,
    grant: string,
    root: string,
    event: string,
    fileName: string,
  ): Promise<void> {
    if (!this.rootIsActive(windowId, grant, root)) return;
    const relative = fileName.split(path.sep).join("/");
    const checked = checkWorkspacePath(relative);
    if (!checked.ok || checked.segments.some((part) =>
      part.startsWith(".") || part === "node_modules")) return;
    const canonicalPath = path.resolve(root, ...checked.segments);
    const key = `${windowId}:${grant}`;
    try {
      const stat = await fs.stat(canonicalPath);
      const entryKind = stat.isDirectory() ? "folder" : "file";
      if (entryKind === "file" && !relative.toLowerCase().endsWith(".md")) return;
      if (!this.rootIsActive(windowId, grant, root)) return;
      // Some platforms report writes and atomic replacements as rename events.
      const changed = event === "change" ||
        (entryKind === "file" && this.knownFiles.get(key)?.known.has(canonicalPath) === true);
      if (entryKind === "file") this.filesForGrant(key).known.add(canonicalPath);
      this.changeSink(windowId, changed
        ? { canonicalPath, kind: "changed", path: relative }
        : { canonicalPath, entryKind, kind: "created", path: relative });
    } catch (error) {
      if (errorCode(error) === "ENOENT" && this.rootIsActive(windowId, grant, root)) {
        const files = this.knownFiles.get(key);
        if (files !== undefined) {
          // A directory read already in flight may still return this path.
          for (const deleted of files.listingDeletes) deleted.add(canonicalPath);
          for (const file of files.known) {
            if (isInside(canonicalPath, file)) files.known.delete(file);
          }
        }
        this.changeSink(windowId, { canonicalPath, kind: "deleted", path: relative });
      }
    }
  }
}
