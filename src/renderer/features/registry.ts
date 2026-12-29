import type {
  FeatureContext,
  FeatureRegistration,
  FeatureRewriteContext,
  InstalledFeatures,
} from "../editor/featureWiring";
import {
  installFeatureRegistrations,
  rewriteFeatureHtmlWith,
} from "./installer";
import * as featureList from "./list";

const registrations: readonly FeatureRegistration[] = Object.values(featureList);

export const featureEditorExtensions = registrations.flatMap(
  (registration) => registration.editorExtensions,
);

export function rewriteFeatureHtml(
  html: string,
  context: FeatureRewriteContext,
): string {
  return rewriteFeatureHtmlWith(registrations, html, context);
}

export function installFeatures(context: FeatureContext): InstalledFeatures {
  return installFeatureRegistrations(registrations, context);
}
