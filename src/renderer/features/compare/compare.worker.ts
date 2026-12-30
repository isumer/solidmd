/// <reference lib="webworker" />

import { isCompareWorkerRequest, type PreparedCompareChanges } from "../../../shared/workers/compare";
import { MAX_PREPARED_COMPARE_TEXT, prepareCompareChanges } from "./prepareChanges";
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

let prepareGeneration = 0;

workerScope.onmessage = (event: MessageEvent<unknown>) => {
  const message: unknown = event.data;
  const trace = typeof message === "object" && message !== null && "comparePhaseRequest" in message;
  const request = trace ? message.comparePhaseRequest : message;
  if (!isCompareWorkerRequest(request)) return;
  if (trace) receiveAt = performance.now();
  (trace ? tracedHandler : handler).handle(request);
  const generation = ++prepareGeneration;
  if (request.left.length + request.right.length > MAX_PREPARED_COMPARE_TEXT) return;
  setTimeout(() => {
    if (generation !== prepareGeneration) return;
    const prepared = prepareCompareChanges(request);
    if (prepared.length > 0) {
      workerScope.postMessage({ id: request.id, prepared } satisfies PreparedCompareChanges);
    }
  }, 0);
};
