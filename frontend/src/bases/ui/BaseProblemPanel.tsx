import { Box, Button, Typography } from "@mui/material";
import { useTranslation } from "react-i18next";
import { TOUCH_TARGET_MIN_SIZE_PX } from "../../theme/constants";
import type { BaseProblem } from "../protocol";
import { describeLimit, describeProblem, isLimitProblem } from "./baseText";

type ProblemAction = "retry" | "open-as-text" | "update-companion";

/** The first action is the best one. */
function actionsFor(problem: BaseProblem): readonly ProblemAction[] {
  switch (problem.kind) {
    case "file":
    case "not-started":
    case "stopped":
      return ["retry"];
    case "invalid":
    case "not-supported":
    case "syntax":
      return ["open-as-text"];
    case "slow":
      return ["retry", "open-as-text"];
    case "notes":
      switch (problem.problem) {
        case "companion-update":
          return ["update-companion", "retry"];
        case "platform-unsupported":
        case "access-denied":
        case "too-many-files":
        case "too-many-notes":
          return ["open-as-text"];
        default:
          return ["retry"];
      }
  }
}

interface BaseProblemPanelProps {
  problem: BaseProblem;
  onRetry: () => void;
  onOpenAsText?: () => void;
  onUpdateCompanion?: () => void;
}

/** Takes the place of the table if there are no results. */
export function BaseProblemPanel({ problem, onRetry, onOpenAsText, onUpdateCompanion }: BaseProblemPanelProps) {
  const { t } = useTranslation();
  const handlers = { retry: onRetry, "open-as-text": onOpenAsText, "update-companion": onUpdateCompanion };
  const labels = {
    retry: t("common.actions.retry"),
    "open-as-text": t("bases.actions.openAsText"),
    "update-companion": t("bases.actions.updateCompanion"),
  };
  const limit = problem.kind === "notes" && isLimitProblem(problem.problem) ? problem.problem : null;
  return (
    <CenteredMessage
      role="alert"
      message={limit ? describeLimit(t, limit) : describeProblem(t, problem)}
      actions={actionsFor(problem).flatMap((id) => {
        const onClick = handlers[id];
        return onClick ? { id, label: labels[id], onClick } : [];
      })}
    />
  );
}

interface CenteredMessageProps {
  role: "alert" | "status";
  message: string;
  actions: readonly { id: string; label: string; onClick: () => void }[];
}

export function CenteredMessage({ role, message, actions }: CenteredMessageProps) {
  return (
    <Box sx={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 2, p: 4, overflowY: "auto", textAlign: "center" }}>
      <Typography role={role} sx={{ maxWidth: "60ch", overflowWrap: "anywhere" }}>
        {message}
      </Typography>
      <Box sx={{ display: "flex", flexWrap: "wrap", justifyContent: "center", gap: 1 }}>
        {actions.map(({ id, label, onClick }) => (
          <Button
            key={id}
            color="inherit"
            variant="outlined"
            onClick={onClick}
            sx={{ "@media (pointer: coarse)": { minHeight: TOUCH_TARGET_MIN_SIZE_PX } }}
          >
            {label}
          </Button>
        ))}
      </Box>
    </Box>
  );
}
