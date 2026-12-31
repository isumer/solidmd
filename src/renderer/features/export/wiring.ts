import type { FeatureRegistration } from "../../editor/featureWiring";
import { PreviewExportCache } from "./cache";
import type { ExportController } from "./controller";

export function createExportFeature(
  loadController: () => Promise<typeof ExportController> =
    () => import("./controller").then(({ ExportController }) => ExportController),
): FeatureRegistration {
  return {
    editorExtensions: [],
    create(context) {
      // Preview updates must populate the cache before the first export command.
      const cache = new PreviewExportCache(context.preview);
      let pending: Promise<ExportController> | undefined;
      let activation = 0;
      const activeId = () => context.documents().find((document) => context.isActive(document))?.id ?? null;

      const open = async (format: "html" | "pdf"): Promise<void> => {
        const targetId = activeId();
        const generation = activation;
        try {
          pending ??= loadController().then((Controller) => new Controller(context, cache))
            .catch((error: unknown) => {
              pending = undefined;
              throw error;
            });
          const controller = await pending;
          if (generation === activation && activeId() === targetId) controller.open(format, targetId);
        } catch (error: unknown) {
          context.showStatus(error instanceof Error ? error.message : String(error));
        }
      };

      return {
        commands: {
          "file.exportHtml": () => open("html"),
          "file.exportPdf": () => open("pdf"),
        },
        documentActivated: () => { activation += 1; },
      };
    },
  };
}

export const exportFeature = createExportFeature();
