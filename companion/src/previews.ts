import type { ComponentType } from "preact";
import { AppPickerPreview } from "./components/AppPickerPreview";
import { NativeEditStatusPreview } from "./components/NativeEditStatusPreview";
import { PreferencesPreview } from "./components/PreferencesPreview";

export interface CompanionPreviewDefinition {
  path: string;
  title: string;
  description: string;
  component: ComponentType;
}

export const COMPANION_PREVIEWS: CompanionPreviewDefinition[] = [
  {
    path: "/preview/app-picker",
    title: "App Picker",
    description: "Preview the native app picker with theme, state, language, direction, text-length, and long-data controls.",
    component: AppPickerPreview,
  },
  {
    path: "/preview/preferences",
    title: "Preferences",
    description: "Preview Companion preferences with theme, localization status, and long-data controls.",
    component: PreferencesPreview,
  },
  {
    path: "/preview/native-edit-status",
    title: "Native Edit Status",
    description: "Preview automatic native-edit status, retained copies, migration recovery, and storage actions.",
    component: NativeEditStatusPreview,
  },
];
