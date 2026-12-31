import type { DocumentRecord } from "../core/document";
import type {
  FeatureContext,
  FeatureHooks,
  FeatureRegistration,
  FeatureRewriteContext,
  InstalledFeatures,
} from "../editor/featureWiring";
import { markerMergeExtension } from "../editor/markerMergeState";
import * as featureList from "./list";

const registrations: readonly FeatureRegistration[] = Object.values(featureList);

// Editor states can outlive the first Merge command.
export const featureEditorExtensions = [
  markerMergeExtension,
  ...registrations.flatMap((registration) => registration.editorExtensions),
];

export function rewriteFeatureHtml(
  html: string,
  context: FeatureRewriteContext,
): string {
  return registrations.reduce(
    (result, registration) => registration.rewriteHtml?.(result, context) ?? result,
    html,
  );
}

function callHooks(
  hooks: readonly FeatureHooks[],
  call: (hook: FeatureHooks) => void,
): void {
  for (const hook of hooks) call(hook);
}

function runCommand(hooks: readonly FeatureHooks[], commandId: string): void {
  for (const hook of hooks) {
    const command = hook.commands?.[commandId];
    if (command !== undefined) {
      command();
      return;
    }
  }
}

export interface DeferredInstalledFeatures extends InstalledFeatures {
  installDeferred(registration: FeatureRegistration): void;
}

export function installFeatures(context: FeatureContext): DeferredInstalledFeatures {
  const hooks = registrations.map((registration) => registration.create(context));
  const installed = new Set(registrations);
  const pendingMarkerSources = new WeakMap<DocumentRecord, string>();
  let started = false;
  return {
    start: () => {
      if (started) return;
      started = true;
      callHooks(hooks, (hook) => hook.start?.());
    },
    installDeferred: (registration) => {
      if (installed.has(registration)) return;
      const hook = registration.create(context);
      hooks.push(hook);
      installed.add(registration);
      if (started) hook.start?.();
      if (hook.documentCreated === undefined && hook.documentActivated === undefined) return;
      for (const document of context.documents()) {
        const source = pendingMarkerSources.get(document);
        if (hook.documentCreated !== undefined && source !== undefined) {
          pendingMarkerSources.delete(document);
          hook.documentCreated(document, source);
        }
        if (context.isActive(document)) hook.documentActivated?.(document, document.scrollTop);
      }
    },
    documentActivated: (document, scrollTop = document.scrollTop) =>
      callHooks(hooks, (hook) => hook.documentActivated?.(document, scrollTop)),
    documentCreated: (document, source) => {
      // Merge detection must use the opened text even when its feature loads later.
      if (source.includes("<<<<<<<") && !hooks.some((hook) => hook.documentCreated !== undefined)) {
        pendingMarkerSources.set(document, source);
      }
      callHooks(hooks, (hook) => hook.documentCreated?.(document, source));
    },
    documentRemoved: (documentId) =>
      callHooks(hooks, (hook) => hook.documentRemoved?.(documentId)),
    documentStateChanged: (documentId, state) =>
      callHooks(hooks, (hook) => hook.documentStateChanged?.(documentId, state)),
    runCommand: (commandId) => runCommand(hooks, commandId),
  };
}
