import type { CompareWorkerRequest, CompareWorkerResponse } from "../../src/shared/workers/compare";

export interface CompareWorkerPhaseTrace {
  readonly timeOrigin: number;
  readonly receiveAt: number;
  readonly postAt: number;
}

type CompareReply = CompareWorkerResponse & { comparePhaseTrace?: CompareWorkerPhaseTrace };

export interface DeliveryCache {
  warmup?: {
    worker: Worker;
    request: CompareWorkerRequest;
    reply: Extract<CompareWorkerResponse, { ok: true }>;
  };
}

export interface CompareDeliveryExperiment {
  readonly cache: DeliveryCache;
  readonly mode: "capture" | "worker" | "replay";
}

// Playwright serializes this function to the renderer. Arm it from the measured click.
export function interceptCompareWorkerDelivery(
  view: Element,
  { trace, experiment }: { trace: boolean; experiment: CompareDeliveryExperiment | null },
) {
  let armed = false;
  let postedAt: number | null = null;
  let replyAt: number | null = null;
  let watchedWorker: Worker | undefined;
  let requestId: number | undefined;
  const post = Worker.prototype.postMessage;
  let workerTrace: CompareWorkerPhaseTrace | undefined;
  let capturedRequest: CompareWorkerRequest | undefined;
  let replayEvent: MessageEvent<CompareReply> | undefined;
  let replayed = false;
  let released = false;
  let restoreWorkerHandler = (): void => {};
  let realReplyAt: number | null = null;
  let realReply: CompareReply | undefined;
  let resolveRealReply: (() => void) | undefined;
  const realReplyDone = experiment?.mode === "replay"
    ? new Promise<void>((resolve) => { resolveRealReply = resolve; })
    : undefined;
  const onReply = (event: MessageEvent<CompareReply>): void => {
    if (event.currentTarget !== watchedWorker || event.data?.id !== requestId) return;
    if (replayed && event !== replayEvent) {
      if (!event.isTrusted) return;
      realReplyAt = performance.now();
      realReply = event.data;
      resolveRealReply?.();
      return;
    }
    if (replyAt !== null) return;
    replyAt = performance.now();
    if (trace && !replayed) workerTrace = event.data.comparePhaseTrace;
    if (experiment?.mode === "capture" && event.isTrusted && event.data.ok &&
      capturedRequest && watchedWorker) {
      experiment.cache.warmup = {
        worker: watchedWorker,
        request: capturedRequest,
        reply: { id: event.data.id, ok: true, state: structuredClone(event.data.state) },
      };
    }
  };
  Worker.prototype.postMessage = function (this: Worker, ...args: [unknown, ...unknown[]]): void {
    const [message] = args;
    let request: CompareWorkerRequest | undefined;
    if (armed && postedAt === null && message !== null &&
      typeof message === "object" && "highlight" in message && "id" in message &&
      typeof message.id === "number") {
      postedAt = performance.now();
      requestId = message.id;
      watchedWorker = this;
      if (experiment !== null && "left" in message && typeof message.left === "string" &&
        "right" in message && typeof message.right === "string" &&
        (message.highlight === "words" || message.highlight === "characters" ||
          message.highlight === "lines" || message.highlight === "none")) {
        request = { id: message.id, left: message.left, right: message.right,
          highlight: message.highlight };
        capturedRequest = request;
      }
      const receive = this.onmessage;
      if (experiment !== null && receive !== null) {
        const wrapped = (event: MessageEvent<CompareReply>): void => {
          const matching = event.currentTarget === watchedWorker && event.data?.id === requestId;
          if (matching && (event.isTrusted || event === replayEvent)) {
            onReply(event);
            // Still run the real request, but never publish its duplicate to the view.
            if (replayed && event !== replayEvent) return;
          }
          receive.call(this, event);
        };
        this.onmessage = wrapped;
        restoreWorkerHandler = () => {
          if (this.onmessage === wrapped) this.onmessage = receive;
        };
        const warmup = experiment.cache.warmup;
        if (experiment.mode === "replay" && warmup && request && this === warmup.worker &&
          request.id !== warmup.request.id && request.left === warmup.request.left &&
          request.right === warmup.request.right && request.highlight === warmup.request.highlight) {
          replayEvent = new MessageEvent<CompareReply>("message", {
            data: { ...warmup.reply, id: request.id },
          });
          const early = replayEvent;
          queueMicrotask(() => {
            if (released || replyAt !== null) return;
            replayed = true;
            this.dispatchEvent(early);
          });
        }
      } else {
        this.addEventListener("message", onReply, true);
      }
      if (trace) args[0] = { comparePhaseRequest: message };
    }
    Reflect.apply(post, this, args);
  };

  return {
    arm() { armed = true; },
    get replayed() { return replayed; },
    read() { return { postedAt, replyAt, requestId, workerTrace }; },
    async finish() {
      if (experiment === null) return {};
      if (!replayed) return { delivery: "worker" as const };
      await realReplyDone;
      if (realReplyAt === null || postedAt === null || !realReply?.ok ||
        JSON.stringify(realReply.state) !== JSON.stringify(experiment.cache.warmup?.reply.state)) {
        throw new Error("Replayed Compare result did not match the real worker response");
      }
      return {
        delivery: "replay" as const,
        realWorkerRoundTrip: realReplyAt - postedAt,
        ...(realReply.comparePhaseTrace ? { realWorkerTrace: {
          ...realReply.comparePhaseTrace,
          rendererTimeOrigin: performance.timeOrigin,
          rendererReceiveAt: realReplyAt,
        } } : {}),
      };
    },
    release() {
      released = true;
      if (replayed && realReplyAt === null) {
        // An aborted sample must invalidate the request before restoring the handler.
        Array.from(view.querySelectorAll<HTMLButtonElement>(".compare-toolbar button"))
          .find((button) => button.textContent === "Close compare")?.click();
      }
      watchedWorker?.removeEventListener("message", onReply, true);
      restoreWorkerHandler();
      Worker.prototype.postMessage = post;
    },
  };
}
