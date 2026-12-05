import { createContext } from "react";

export const ViewerDeleteConfirmationContext = createContext(false);
export const viewerFullscreenContainer = () => document.fullscreenElement ?? document.body;
