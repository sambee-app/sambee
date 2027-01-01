import { useSyncExternalStore } from "react";
import type { BaseDraft, BaseDraftState } from "../baseDraft";

export const useBaseDraft = (draft: BaseDraft): BaseDraftState => useSyncExternalStore(draft.subscribe, draft.getState);
