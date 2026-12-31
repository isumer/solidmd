import type { DocumentRecord } from "../core/document";
import { formatMessage } from "../core/messages";
import type { FeatureRegistration } from "../editor/featureWiring";
import type { DeferredInstalledFeatures } from "./registry";

export function deferFeature(
  importFeature: () => Promise<FeatureRegistration>,
  installed: Pick<DeferredInstalledFeatures, "installDeferred" | "runCommand">,
) {
  let pending: Promise<void> | undefined;
  const load = (): Promise<void> => {
    pending ??= importFeature().then((registration) => {
      installed.installDeferred(registration);
    }).catch((error: unknown) => {
      pending = undefined;
      throw error;
    });
    return pending;
  };
  return {
    load,
    run: async (command: string, isCurrent = () => true): Promise<void> => {
      await load();
      if (isCurrent()) installed.runCommand(command);
    },
  };
}

export interface DeferredDocumentContext {
  documents(): readonly DocumentRecord[];
  active(): DocumentRecord | null;
  showStatus(message: string): void;
}

export function deferDocumentCommand(
  feature: Pick<ReturnType<typeof deferFeature>, "run">,
  command: "file.compareOpen" | "file.mergeOpen",
  context: DeferredDocumentContext,
): () => Promise<void> {
  return async () => {
    const documents = [...context.documents()];
    const active = context.active();
    if (documents.length < 2 || (command === "file.mergeOpen" && active === null)) {
      context.showStatus(formatMessage(command === "file.compareOpen" ? "compare.needTwo" : "merge.needTwo", {}));
      return;
    }
    await feature.run(command, () => {
      const current = context.documents();
      return context.active() === active && current.length === documents.length &&
        documents.every((document, index) => current[index] === document);
    });
  };
}
