import { Box, ToggleButton, ToggleButtonGroup, Typography } from "@mui/material";
import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { ThemeSelector } from "../../components/ThemeSelector";
import { getCurrentRegionalLocale } from "../../i18n";
import { logger } from "../../services/logger";
import { BaseDraft } from "../baseDraft";
import type { LinkValue } from "../links";
import type { BaseDataSource, BaseResponse } from "../protocol";
import { BaseView } from "../ui/BaseView";
import { PREVIEW_BASE, PREVIEW_PROPERTIES, type PreviewRequest, type PreviewResponse, type SaveMode } from "./generatedBase";
import workerUrl from "./generatedBase.worker.ts?worker&url";

const ROW_COUNTS = [0, 50, 5_000, 20_000];
const DEFAULT_ROW_COUNT = 50;
const SLOW_READING_SECONDS = 6;
const BASE_SAVE_MS = 300;

let previewCount = 0;

interface PreviewSource extends BaseDataSource {
  id: number;
  change: () => void;
  setSaveMode: (mode: SaveMode) => void;
  dispose: () => void;
}

function createPreviewSource(rows: number, readingSeconds: number): PreviewSource {
  const listeners = new Set<(response: BaseResponse) => void>();
  const publish = (response: BaseResponse) => {
    for (const listener of listeners) listener(response);
  };
  const searches = new Map<number, (files: readonly LinkValue[]) => void>();
  let lastSearchId = 0;
  let starts = 0;
  let saveMode: SaveMode = "normal";
  const start = () => {
    // The browser lets a request wait for an earlier one with the same address. If the first script request hangs, a
    // restart needs another address.
    const url = new URL(workerUrl, window.location.href);
    if (starts > 0) url.searchParams.set("restart", String(starts));
    starts += 1;
    const started = new Worker(url, { type: "module" });
    started.onmessage = ({ data }: MessageEvent<PreviewResponse>) => {
      if (data.type !== "preview-files") return publish(data);
      searches.get(data.searchId)?.(data.files);
      searches.delete(data.searchId);
    };
    started.onerror = (event) => {
      logger.error("Preview: worker failed", { message: event.message }, "bases-preview");
      publish({ type: "failed", requestId: null, problem: { kind: "stopped" } });
    };
    const locale = getCurrentRegionalLocale();
    started.postMessage({ type: "preview-options", rows, readingSeconds, locale } satisfies PreviewRequest);
    started.postMessage({ type: "preview-saves", mode: saveMode } satisfies PreviewRequest);
    started.postMessage({ type: "show-draft", text: draft.text } satisfies PreviewRequest);
    return started;
  };
  const draft: BaseDraft = new BaseDraft({
    show: (text) => post({ type: "show-draft", text }),
    // Nothing is stored, so a reload of the page shows the original base again.
    save: async () => {
      await new Promise((resolve) => setTimeout(resolve, BASE_SAVE_MS));
      return saveMode === "locked" ? { status: "failed", problem: { kind: "locked" } } : { status: "saved", revision: null };
    },
  });
  draft.fileRead({ text: PREVIEW_BASE, revision: null, isUtf8: true }, null);
  let worker = start();
  const post = (request: PreviewRequest) => worker.postMessage(request);
  previewCount += 1;
  return {
    id: previewCount,
    draft,
    propertyNames: async () => PREVIEW_PROPERTIES,
    post,
    restart: () => {
      worker.terminate();
      worker = start();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    suggestFiles: (_rowId, text) =>
      new Promise((resolve) => {
        lastSearchId += 1;
        searches.set(lastSearchId, resolve);
        post({ type: "preview-files", searchId: lastSearchId, text });
      }),
    change: () => post({ type: "preview-change" }),
    setSaveMode: (mode) => {
      saveMode = mode;
      post({ type: "preview-saves", mode });
    },
    dispose: () => worker.terminate(),
  };
}

/** Development page at `/dev/bases`. It shows the table with generated data, for tests of the table without a server. */
export default function BaseTablePreview() {
  const [params, setParams] = useSearchParams();
  const rows = Number(params.get("rows") ?? DEFAULT_ROW_COUNT);
  const slow = params.has("slow");
  const [opened, setOpened] = useState("");
  const [saveMode, setSaveMode] = useState<SaveMode>("normal");
  const [source, setSource] = useState<PreviewSource | null>(null);
  useEffect(() => {
    // Strict mode runs each effect twice. Without the timer, it starts a second worker, which then waits for the
    // script request of the first one.
    let created: PreviewSource | null = null;
    const timer = setTimeout(() => {
      created = createPreviewSource(rows, slow ? SLOW_READING_SECONDS : 0);
      setSource(created);
    });
    return () => {
      clearTimeout(timer);
      created?.dispose();
    };
  }, [rows, slow]);

  useEffect(() => source?.setSaveMode(saveMode), [source, saveMode]);

  const open = (path: string) => {
    logger.info("Preview: open note", { path }, "bases-preview");
    setOpened(path);
  };

  return (
    <Box sx={{ height: "100dvh", display: "flex", flexDirection: "column" }}>
      <Box
        sx={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 1, px: 1, py: 0.5, borderBottom: 1, borderColor: "divider" }}
      >
        <Typography variant="caption">Preview</Typography>
        <ToggleButtonGroup
          size="small"
          exclusive
          value={rows}
          onChange={(_event, value: number | null) => value !== null && setParams({ rows: String(value), ...(slow && { slow: "" }) })}
        >
          {ROW_COUNTS.map((count) => (
            <ToggleButton key={count} value={count} sx={{ py: 0 }}>
              {count}
            </ToggleButton>
          ))}
        </ToggleButtonGroup>
        <ToggleButton
          size="small"
          value="slow"
          selected={slow}
          sx={{ py: 0 }}
          onChange={() => setParams({ rows: String(rows), ...(!slow && { slow: "" }) })}
        >
          Slow first reading
        </ToggleButton>
        <ToggleButton size="small" value="change" sx={{ py: 0 }} onChange={() => source?.change()}>
          Change notes
        </ToggleButton>
        <ToggleButtonGroup
          size="small"
          exclusive
          value={saveMode}
          onChange={(_event, mode: SaveMode | null) => setSaveMode(mode ?? "normal")}
        >
          <ToggleButton value="slow" sx={{ py: 0 }}>
            Slow saves
          </ToggleButton>
          <ToggleButton value="locked" sx={{ py: 0 }}>
            Locked notes
          </ToggleButton>
          <ToggleButton value="changed" sx={{ py: 0 }}>
            Changed notes
          </ToggleButton>
        </ToggleButtonGroup>
        <ThemeSelector />
        <Typography variant="caption" noWrap data-testid="opened-note" sx={{ flex: 1, minWidth: 0 }}>
          {opened && `Opened: ${opened}`}
        </Typography>
      </Box>
      <Box sx={{ flex: 1, minHeight: 0 }}>
        {source && (
          <BaseView
            key={source.id}
            title="Projects"
            source={source}
            onClose={() => setOpened("(closed)")}
            onOpenNote={open}
            onOpenAsText={() => setOpened("(text)")}
          />
        )}
      </Box>
    </Box>
  );
}
