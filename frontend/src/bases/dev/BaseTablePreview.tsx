import { Box, ToggleButton, ToggleButtonGroup, Typography } from "@mui/material";
import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { ThemeSelector } from "../../components/ThemeSelector";
import { logger } from "../../services/logger";
import type { BaseDataSource, BaseResponse } from "../protocol";
import { BaseView } from "../ui/BaseView";
import type { PreviewRequest } from "./generatedBase";

const ROW_COUNTS = [0, 50, 5_000, 20_000];
const DEFAULT_ROW_COUNT = 50;
const SLOW_READING_SECONDS = 6;

let previewCount = 0;

interface PreviewSource extends BaseDataSource {
  id: number;
  change: () => void;
  dispose: () => void;
}

function createPreviewSource(rows: number, readingSeconds: number): PreviewSource {
  const worker = new Worker(new URL("./generatedBase.worker.ts", import.meta.url), { type: "module" });
  const post = (request: PreviewRequest) => worker.postMessage(request);
  post({ type: "preview-options", rows, readingSeconds });
  previewCount += 1;
  return {
    id: previewCount,
    post,
    subscribe(listener) {
      const receive = ({ data }: MessageEvent<BaseResponse>) => listener(data);
      worker.addEventListener("message", receive);
      return () => worker.removeEventListener("message", receive);
    },
    change: () => post({ type: "preview-change" }),
    dispose: () => worker.terminate(),
  };
}

/** Development page at `/dev/bases`. It shows the table with generated data, before the real worker exists. */
export default function BaseTablePreview() {
  const [params, setParams] = useSearchParams();
  const rows = Number(params.get("rows") ?? DEFAULT_ROW_COUNT);
  const slow = params.has("slow");
  const [opened, setOpened] = useState("");
  const [source, setSource] = useState<PreviewSource | null>(null);
  useEffect(() => {
    const created = createPreviewSource(rows, slow ? SLOW_READING_SECONDS : 0);
    setSource(created);
    return () => created.dispose();
  }, [rows, slow]);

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
        <ThemeSelector />
        <Typography variant="caption" noWrap data-testid="opened-note" sx={{ flex: 1, minWidth: 0 }}>
          {opened && `Opened: ${opened}`}
        </Typography>
      </Box>
      <Box sx={{ flex: 1, minHeight: 0 }}>
        {source && (
          <BaseView key={source.id} filename="Projects.base" source={source} onClose={() => setOpened("(closed)")} onOpenNote={open} />
        )}
      </Box>
    </Box>
  );
}
