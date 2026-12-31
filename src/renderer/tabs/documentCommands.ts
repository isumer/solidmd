import type { EditorView } from "@codemirror/view";

import { compareMenu } from "../../shared/ipc/menu/compare";
import { composeMenuItems } from "../../shared/ipc/menu/compose";
import { fileMenu } from "../../shared/ipc/menu/file";
import { mergeMenu } from "../../shared/ipc/menu/merge";
import { viewMenu } from "../../shared/ipc/menu/view";
import {
  type MenuCommandMessage,
  type MenuContribution,
} from "../../shared/ipc/menu";
import type { Result } from "../../shared/ipc/result";
import { formatMessage } from "../core/messages";
import { createCommandRegistry } from "../core/commands";
import { createContextKeys } from "../core/contextKeys";
import { installKeymap } from "../core/keymap";
import { dispatchRedo, dispatchUndo } from "../editor/editor";
import { contributeMenu, onMenuCommand } from "../platform/api";

export function platformName(platform: string): "darwin" | "linux" | "win32" {
  if (platform.startsWith("Mac")) {
    return "darwin";
  }
  return platform.startsWith("Win") ? "win32" : "linux";
}

export function selectFocusedDocument<T>(
  primary: T,
  secondary: T,
  secondaryHasFocus: boolean,
): T {
  return secondaryHasFocus ? secondary : primary;
}

// The renderer composes its own item list; main composes the same list
// from the same declaration files (test/unit/tabsDocumentCommands.test.ts).
export const menuItems = composeMenuItems([
  fileMenu,
  compareMenu,
  mergeMenu,
  viewMenu,
]);

function accelerator(
  item: (typeof menuItems)[number],
  platform: "darwin" | "linux" | "win32",
): string {
  return platform === "darwin" && "darwinAccelerator" in item
    ? item.darwinAccelerator
    : item.accelerator;
}

export function menuContribution(
  platform: "darwin" | "linux" | "win32" = platformName(navigator.platform),
): MenuContribution {
  return {
    fileMenuTitle: formatMessage(fileMenu.menuTitleKey, {}),
    viewMenuTitle: formatMessage(viewMenu.menuTitleKey, {}),
    items: menuItems.map((item) => ({
      id: item.id,
      title: formatMessage(item.titleKey, {}),
      accelerator: accelerator(item, platform),
    })),
  };
}

export interface DocumentCommandsOptions {
  editor(): EditorView;
  onError(error: unknown): void;
  onResult(result: Result<void>): void;
  compare(): void;
  featureCommand(commandId: string): void;
  merge(): void;
  open(): Promise<void>;
  otherView?(target: string, action: "clone" | "move"): void;
  redo?(): void;
  save(saveAs: boolean): Promise<void>;
  exportHtml?(): void;
  exportPdf?(): void;
  undo?(): void;
  toggleFullScreen(): Promise<void>;
}

export class DocumentCommands {
  private readonly contextKeys = createContextKeys();
  private readonly commandContext = { contextKeys: this.contextKeys };
  private readonly commands = createCommandRegistry();
  private pendingOpen: Promise<boolean> | null = null;
  constructor(private readonly options: DocumentCommandsOptions) {
    this.register();
    onMenuCommand((item) => this.runMenu(item));
    installKeymap(document, {
      registry: this.commands,
      context: this.commandContext,
      platform: platformName(navigator.platform),
    });
    this.refresh();
    void this.publish().catch(options.onError);
  }

  refresh(): void {
    const editor = this.editor();
    const keys = new Set<string>();
    if (editor.hasFocus) {
      keys.add("editorFocus");
    }
    if (editor.state.selection.ranges.some((range) => !range.empty)) {
      keys.add("hasSelection");
    }
    this.contextKeys.set(keys);
  }

  run(id: string, target: string): void {
    void this.commands.run(id, this.commandContext, undefined, target);
  }

  private register(): void {
    this.commands.register({
      id: "file.open",
      titleKey: "menu.open",
      run: () => this.open(),
    });
    this.commands.register({
      id: "file.save",
      titleKey: "menu.save",
      run: () => this.options.save(false),
    });
    this.commands.register({
      id: "file.saveAs",
      titleKey: "menu.saveAs",
      run: () => this.options.save(true),
    });
    this.commands.register({
      id: "file.exportHtml",
      titleKey: "menu.exportHtml",
      run: this.options.exportHtml ?? (() => undefined),
    });
    this.commands.register({
      id: "file.exportPdf",
      titleKey: "menu.exportPdf",
      run: this.options.exportPdf ?? (() => undefined),
    });
    this.commands.register({
      id: "file.compareOpen",
      titleKey: "menu.compareOpen",
      run: () => this.afterOpen(this.options.compare),
    });
    this.commands.register({
      id: "file.mergeOpen",
      titleKey: "menu.mergeOpen",
      run: () => this.afterOpen(this.options.merge),
    });
    this.commands.register({
      id: "undo",
      titleKey: "menu.undo",
      run: () => this.runUndo(),
    });
    this.commands.register({
      id: "redo",
      titleKey: "menu.redo",
      run: () => this.runRedo(),
    });
    this.commands.register({
      id: "tab.moveToOtherView",
      titleKey: "tab.moveToOtherView",
      run: (_context, _args, target) => this.runOtherView(target, "move"),
    });
    this.commands.register({
      id: "tab.cloneToOtherView",
      titleKey: "tab.cloneToOtherView",
      run: (_context, _args, target) => this.runOtherView(target, "clone"),
    });
    for (const item of viewMenu.items) {
      this.commands.register({
        id: item.commandId,
        titleKey: item.titleKey,
        run: item.commandId === "view.toggleFullScreen"
          ? this.options.toggleFullScreen
          : () => this.options.featureCommand(item.commandId),
      });
    }
  }

  private async open(): Promise<void> {
    const operation = this.options.open();
    const tracked = operation.then(() => true, () => false);
    this.pendingOpen = tracked;
    try {
      await operation;
    } finally {
      if (this.pendingOpen === tracked) this.pendingOpen = null;
    }
  }

  private async afterOpen(command: () => void): Promise<void> {
    const pending = this.pendingOpen;
    if (pending !== null && !await pending) return;
    command();
  }

  private editor(): EditorView {
    return this.options.editor();
  }

  private runUndo(): void {
    if (this.options.undo) this.options.undo();
    else dispatchUndo(this.editor());
  }

  private runRedo(): void {
    if (this.options.redo) this.options.redo();
    else dispatchRedo(this.editor());
  }

  private runOtherView(
    target: string | undefined,
    action: "clone" | "move",
  ): void {
    if (target !== undefined) {
      this.options.otherView?.(target, action);
    }
  }

  private runMenu(menuItemId: MenuCommandMessage): void {
    const item = menuItems.find((candidate) => candidate.id === menuItemId);
    if (item === undefined) return;
    void this.commands.run(item.commandId, this.commandContext, undefined, "menu")
      .catch(this.options.onError);
  }

  private async publish(): Promise<void> {
    this.options.onResult(await contributeMenu(menuContribution()));
  }
}
