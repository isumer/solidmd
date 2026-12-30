/// <reference lib="webworker" />

import { CompareWorkerHandler } from "./worker";

const workerScope = self as unknown as DedicatedWorkerGlobalScope;
const handler = new CompareWorkerHandler((response) => workerScope.postMessage(response));

let receiveAt = 0;
const tracedHandler = new CompareWorkerHandler((response) => {
  const postAt = performance.now();
  workerScope.postMessage({
    ...response,
    comparePhaseTrace: { timeOrigin: performance.timeOrigin, receiveAt, postAt },
  });
});

workerScope.onmessage = (event: MessageEvent<unknown>) => {
  const request: unknown = event.data;
  if (typeof request === "object" && request !== null &&
    "comparePhaseRequest" in request) {
    receiveAt = performance.now();
    tracedHandler.handle(request.comparePhaseRequest);
    return;
  }
  handler.handle(request);
};
