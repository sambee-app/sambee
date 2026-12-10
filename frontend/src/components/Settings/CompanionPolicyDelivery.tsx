import { Refresh as RefreshIcon } from "@mui/icons-material";
import { Box, Button, Divider, Stack, Typography } from "@mui/material";
import { Fragment } from "react";
import { useTranslation } from "react-i18next";
import { companionSettingsSync, type SettingsSyncPhase, useCompanionSettingsSync } from "../../services/companionSettingsSync";
import { COMPANION_SETTINGS_SECTIONS } from "../../types/companionSettings";
import { FormRow, FormSurface } from "../Form/FormLayout";
import { SettingsInlineAlert } from "./SettingsFeedback";
import { SettingsGroup } from "./SettingsGroup";
import { settingsFormSurfaceUtilityButtonSx } from "./settingsButtonStyles";

export function CompanionDirectoryStatus({ isAdmin: _isAdmin }: { isAdmin: boolean }) {
  const { t } = useTranslation();
  return (
    <SettingsGroup title={t("settings.directorySearch.deviceTitle")}>
      <CompanionPolicyDelivery />
    </SettingsGroup>
  );
}

export function CompanionPolicyDelivery() {
  const { t } = useTranslation();
  const snapshot = useCompanionSettingsSync();
  const busy = snapshot.phase === "synchronizing";
  const needsRetry = snapshot.phase === "delivery_failed" || snapshot.phase === "pairing_required";
  const warning = needsRetry || snapshot.phase === "authority_conflict" || snapshot.phase === "update_required";
  const phaseLabel = (phase: SettingsSyncPhase) => t(`settings.companionSync.${phase}`);
  return (
    <FormSurface testId="companion-settings-surface">
      <FormRow sx={{ py: 0, gridTemplateColumns: { md: "minmax(0, 1fr) auto" } }}>
        <Stack spacing={1.5} sx={{ minWidth: 0, overflowWrap: "anywhere" }}>
          <Box
            component="dl"
            sx={{
              display: "grid",
              gridTemplateColumns: { sm: "minmax(0, 2fr) minmax(0, 3fr)" },
              columnGap: 2,
              rowGap: { xs: 0.25, sm: 0.75 },
              m: 0,
            }}
          >
            {COMPANION_SETTINGS_SECTIONS.map((section) => (
              <Fragment key={section}>
                <Typography component="dt" variant="body2" sx={{ fontWeight: 600 }}>
                  {t(`settings.companionSync.sections.${section}`)}
                </Typography>
                <Typography component="dd" variant="body2" sx={{ m: 0, "&:not(:last-child)": { mb: { xs: 0.75, sm: 0 } } }}>
                  {t(`settings.companionSync.results.${snapshot.sections[section] ?? snapshot.phase}`)}
                </Typography>
              </Fragment>
            ))}
          </Box>
          {snapshot.status?.authoritative_origin && (
            <Typography variant="body2" color="text.secondary">
              {t("settings.companionSync.authority", { origin: snapshot.status.authoritative_origin })}
            </Typography>
          )}
        </Stack>
        <Box sx={{ display: "flex", justifyContent: { md: "flex-end" }, mt: { xs: 1.5, md: 0 } }}>
          <Button
            variant="outlined"
            startIcon={<RefreshIcon />}
            sx={[settingsFormSurfaceUtilityButtonSx, { maxWidth: "100%", overflowWrap: "anywhere" }]}
            disabled={busy}
            onClick={() => companionSettingsSync.request(false, true)}
          >
            {t(needsRetry ? "common.actions.retry" : "settings.directorySearch.refresh")}
          </Button>
        </Box>
      </FormRow>
      <Divider sx={{ my: 1.5 }} />
      <SettingsInlineAlert severity={warning ? "warning" : "info"} role="status" iconOnlyColor sx={{ mb: 0 }}>
        {snapshot.message ?? phaseLabel(snapshot.phase)}
      </SettingsInlineAlert>
    </FormSurface>
  );
}
