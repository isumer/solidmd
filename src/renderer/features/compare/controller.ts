import "./compare.css";

import type { ReadDocumentResponse } from "../../../shared/ipc/io";
import type { Result } from "../../../shared/ipc/result";
import type {
  CompareState,
  CompareWorkerRequest,
  CompareWorkerResponse,
  HighlightMode,
  PreparedCompareChanges,
} from "../../../shared/workers/compare";
import { messageParams, type DocumentRecord } from "../../core/document";
import { formatMessage } from "../../core/messages";
import { applyChangeToRight, moveDifference } from "./state";
import { CompareView } from "./view";

interface WorkerPort {
  onmessage: ((event: MessageEvent<CompareWorkerResponse | PreparedCompareChanges>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  postMessage(request: CompareWorkerRequest): void;
  terminate(): void;
}

export interface CompareControllerOptions {
  applyRight?(target: DocumentRecord, text: string): boolean;
  documents(): readonly DocumentRecord[];
  editor: HTMLElement;
  isActive?(document: DocumentRecord): boolean;
  preview: HTMLElement;
  readClipboard?(): Promise<string>;
  readSaved(grant: string): Promise<Result<ReadDocumentResponse>>;
  showStatus(message?: string): void;
  workspace: HTMLElement;
  workerFactory?: () => WorkerPort;
  workerUrl?: URL;
}

function createWorker(options: CompareControllerOptions): WorkerPort {
  if (options.workerFactory) return options.workerFactory();
  if (!options.workerUrl) throw new Error("A compare worker URL is required.");
  return new Worker(options.workerUrl, { type: "module" });
}

export class CompareController {
  private worker: WorkerPort;
  private readonly view: CompareView;
  private requestId = 0;
  private displayedRequest: CompareWorkerRequest | null = null;
  private pendingRequest: CompareWorkerRequest | null = null;
  private prepared: readonly CompareState[] = [];
  private renderedAhead: CompareState | null = null;
  private sourceReadId = 0;
  private state: CompareState | null = null;
  private pair: readonly [DocumentRecord, DocumentRecord] | null = null;
  private source: "documents" | "saved" | "clipboard" = "documents";
  private sourceText: string | null = null;
  private hiddenState: { editor: string | null; preview: string | null } | null = null;

  constructor(private readonly options: CompareControllerOptions) {
    this.worker = createWorker(options);
    this.view = new CompareView({
      applyChange: (changeIndex) => this.applyChange(changeIndex),
      close: () => this.close(),
      compareClipboard: () => { void this.compareClipboard(); },
      compareSaved: () => { void this.compareSaved(); },
      highlight: (mode) => this.setHighlight(mode),
      move: (direction) => this.move(direction),
    });
    options.workspace.append(this.view.root);
    this.bindWorker();
    document.addEventListener("keydown", (event) => this.keydown(event), true);
  }

  open(): void {
    const documents = this.options.documents();
    if (documents.length < 2) {
      this.options.showStatus(formatMessage("compare.needTwo", {}));
      return;
    }
    const active = documents.find((document) => this.options.isActive?.(document)) ??
      documents[documents.length - 1] as DocumentRecord;
    const other = [...documents].reverse().find((document) => document !== active);
    if (!other) return;
    this.sourceReadId += 1;
    this.pair = [other, active];
    this.source = "documents";
    this.sourceText = null;
    this.hiddenState ??= {
      editor: this.options.editor.getAttribute("hidden"),
      preview: this.options.preview.getAttribute("hidden"),
    };
    this.options.editor.hidden = true;
    this.options.preview.hidden = true;
    this.options.workspace.classList.add("compare-open");
    this.request("words");
  }

  close(): void {
    this.requestId += 1;
    this.sourceReadId += 1;
    this.pendingRequest = null;
    this.displayedRequest = null;
    this.prepared = [];
    this.renderedAhead = null;
    this.pair = null;
    this.state = null;
    this.view.hide();
    this.restoreHiddenState();
    this.options.workspace.classList.remove("compare-open");
  }

  private request(highlight: HighlightMode, prepared?: CompareState): void {
    if (!this.pair) return;
    const request = this.requestContent();
    const message = { id: ++this.requestId, left: request.left, right: request.right, highlight };
    this.pendingRequest = message;
    this.prepared = [];
    this.renderedAhead = prepared ?? null;
    this.worker.postMessage(message);
    if (prepared) this.renderResult(message, prepared);
  }

  private receive(response: CompareWorkerResponse | PreparedCompareChanges): void {
    const request = this.pendingRequest;
    if (response.id !== request?.id || !this.pair) return;
    if ("prepared" in response) {
      if (this.displayedRequest === request) this.prepared = response.prepared;
      return;
    }
    if (!response.ok) {
      this.fail(response.message);
      return;
    }
    if (this.renderedAhead === null) {
      this.renderResult(request, response.state);
    } else if (JSON.stringify(this.renderedAhead) !== JSON.stringify(response.state)) {
      this.fail(formatMessage("compare.workerFailed", {}));
    }
  }

  private renderResult(message: CompareWorkerRequest, state: CompareState): void {
    this.displayedRequest = message;
    this.state = state;
    const request = this.requestContent();
    this.view.show(request.leftName, request.rightName, state, this.source === "documents");
    this.view.reveal(state.selectedChange);
  }

  private setHighlight(highlight: HighlightMode): void {
    this.request(highlight);
  }

  private async compareSaved(): Promise<void> {
    if (!this.pair) return;
    const id = ++this.sourceReadId;
    const document = this.pair[1];
    const grant = document.grant;
    const isCurrent = (): boolean => id === this.sourceReadId && document.grant === grant;
    if (grant === null) {
      this.options.showStatus(formatMessage("compare.savedFailed", {}));
      return;
    }
    try {
      const result = await this.options.readSaved(grant);
      if (!isCurrent()) return;
      if (!result.ok) {
        this.options.showStatus(formatMessage(
          result.error.messageKey, messageParams(result.error.params, document.name),
        ));
        return;
      }
      this.source = "saved";
      this.sourceText = result.value.text;
      this.request(this.state?.highlight ?? "words");
    } catch {
      if (isCurrent()) this.options.showStatus(formatMessage("compare.savedFailed", {}));
    }
  }

  private async compareClipboard(): Promise<void> {
    if (!this.pair) return;
    const id = ++this.sourceReadId;
    try {
      const read = this.options.readClipboard ?? (() => navigator.clipboard.readText());
      const text = await read();
      if (id !== this.sourceReadId) return;
      this.sourceText = text;
      this.source = "clipboard";
      this.request(this.state?.highlight ?? "words");
    } catch {
      if (id === this.sourceReadId) {
        this.options.showStatus(formatMessage("compare.clipboardFailed", {}));
      }
    }
  }

  private applyChange(changeIndex: number): void {
    if (!this.state || this.source !== "documents" || !this.pair) return;
    const [left, target] = this.pair;
    const documents = this.options.documents();
    if (!documents.includes(left) || !documents.includes(target)) {
      this.rejectApply();
      return;
    }
    const request = this.displayedRequest;
    const content = this.requestContent();
    if (!request || request !== this.pendingRequest ||
      request.left !== content.left || request.right !== content.right ||
      request.highlight !== this.state.highlight) {
      this.options.showStatus(formatMessage("compare.applyStale", {}));
      if (request === this.pendingRequest) this.request(this.state.highlight);
      return;
    }
    const prepared = this.prepared[changeIndex];
    const right = applyChangeToRight(this.state, changeIndex);
    if (!this.options.applyRight?.(target, right)) {
      this.rejectApply();
      return;
    }
    this.sourceText = right;
    this.request(this.state.highlight, prepared);
    this.sourceText = null;
  }

  private rejectApply(): void {
    this.close();
    this.options.showStatus(formatMessage("compare.applyStale", {}));
  }

  private requestContent(): {
    left: string;
    leftName: string;
    right: string;
    rightName: string;
  } {
    if (!this.pair) throw new Error("A compare pair is required.");
    const [left, right] = this.pair;
    const leftName = left.name ?? "Untitled";
    const rightName = right.name ?? "Untitled";
    if (this.source === "documents") {
      return {
        left: left.state.doc.toString(),
        leftName,
        right: this.sourceText ?? right.state.doc.toString(),
        rightName,
      };
    }
    return {
      left: right.state.doc.toString(),
      leftName: `${rightName} (current)`,
      right: this.sourceText ?? "",
      rightName: this.source === "saved" ? `${rightName} (saved)` : "Clipboard",
    };
  }

  private move(direction: 1 | -1): void {
    if (!this.state) return;
    const previous = this.state.selectedChange;
    this.state = moveDifference(this.state, direction);
    this.view.moveSelection(previous, this.state.selectedChange);
  }

  private keydown(event: KeyboardEvent): void {
    if (!this.pair || event.key !== "F7" || event.ctrlKey || event.altKey || event.metaKey) {
      return;
    }
    event.preventDefault();
    this.move(event.shiftKey ? -1 : 1);
  }

  private bindWorker(): void {
    this.worker.onmessage = (event) => this.receive(event.data);
    this.worker.onerror = () => this.fail(formatMessage("compare.workerFailed", {}));
  }

  private fail(message: string): void {
    this.close();
    this.options.showStatus(message);
    this.worker.onmessage = null;
    this.worker.onerror = null;
    this.worker.terminate();
    this.worker = createWorker(this.options);
    this.bindWorker();
  }

  private restoreHiddenState(): void {
    if (!this.hiddenState) return;
    this.restoreHidden(this.options.editor, this.hiddenState.editor);
    this.restoreHidden(this.options.preview, this.hiddenState.preview);
    this.hiddenState = null;
  }

  private restoreHidden(element: HTMLElement, value: string | null): void {
    if (value === null) element.removeAttribute("hidden");
    else element.setAttribute("hidden", value);
  }
}
