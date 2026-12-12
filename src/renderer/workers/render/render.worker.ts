/// <reference lib="webworker" />

import { RenderWorkerHandler } from "./handler";

const workerScope = self as unknown as DedicatedWorkerGlobalScope;

const handler = new RenderWorkerHandler((response) => {
  if (!("op" in response) && response.ok && response.mode === "append") {
    const index = Number(response.blocks[0]?.id.slice(6));
    const windowStart = [2048, 12288, 26624, 32768].find(
      (start) => index >= start && index < start + 128,
    );
    if (windowStart !== undefined) {
      workerScope.postMessage({
        ...response,
        fillWindowStart: windowStart,
        fillPostedAt: performance.timeOrigin + performance.now(),
      });
      return;
    }
  }
  workerScope.postMessage(response);
});

workerScope.onmessage = (event: MessageEvent<unknown>) => {
  handler.handle(event.data);
};
