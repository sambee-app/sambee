import { Alert, Box, Button, FormControlLabel, Switch, TextField, Typography, useMediaQuery, useTheme } from "@mui/material";
import { useCallback, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { FormFieldLabel, FormGroup, FormRow, FormSurface, formFieldControlSx, formOutlinedControlSx } from "../components/Form/FormLayout";
import { SettingSaveStatus, SettingSaveStatusAdornment } from "../components/Settings/SettingSaveStatus";
import { SettingsGroup } from "../components/Settings/SettingsGroup";
import { SettingsPage } from "../components/Settings/SettingsPage";
import { SettingsSectionList } from "../components/Settings/SettingsSectionList";
import { SettingsLoadingState } from "../components/Settings/SettingsState";
import { SETTINGS_DATA_CACHE_KEYS } from "../components/Settings/settingsDataSources";
import { useCachedAsyncData } from "../hooks/useCachedAsyncData";
import { useRestoreFocusAfterPending } from "../hooks/useRestoreFocusAfterPending";
import { useSystemSettingPersistence } from "../hooks/useSystemSettingPersistence";
import api from "../services/api";
import { isApiError, type NativeEditIntegerField, type NativeEditSettingUpdate, type NativeEditSettings as SettingsData } from "../types";
import { getApiErrorMessage } from "../utils/apiErrors";

const loadSettings = () => api.getNativeEditSettings();

type NumericNativeEditField = "cleanup_retention_hours" | "storage_budget_gib";

function NumericPolicyField({
  field,
  setting,
  inactiveNote,
  onSaved,
}: {
  field: NumericNativeEditField;
  setting: NativeEditIntegerField;
  inactiveNote?: string | null;
  onSaved: (update: NativeEditSettingUpdate) => void;
}) {
  const { t } = useTranslation();
  const desktop = useMediaQuery(useTheme().breakpoints.up("md"));
  const id = useId();
  const [draft, setDraft] = useState<string | null>(null);
  const [touched, setTouched] = useState(false);
  const submittedDraft = useRef<string | null>(null);
  const persistence = useSystemSettingPersistence<NativeEditSettingUpdate>(
    (update, options) => api.updateNativeEditSettings(update, options),
    (error) => getApiErrorMessage(error, t("settings.nativeEdit.saveFailed"))
  );
  const pending = persistence.isPending(field);
  const restoreFocus = useRestoreFocusAfterPending(pending);
  const raw = draft ?? String(setting.value);
  const value = Number(raw);
  const valid = /^\d+$/.test(raw) && Number.isSafeInteger(value) && value >= setting.min_value && value <= setting.max_value;
  const label = t(`settings.nativeEdit.${field}.label`);
  const baseDescription = t("settings.nativeEdit.bounds", {
    description: t(`settings.nativeEdit.${field}.description`),
    defaultValue: setting.default_value,
    min: setting.min_value,
    max: setting.max_value,
  });
  const description = inactiveNote ? `${baseDescription} ${inactiveNote}` : baseDescription;
  const error =
    persistence.fieldErrors[field] ??
    (touched && !valid
      ? t("settings.nativeEdit.validation", {
          min: setting.min_value,
          max: setting.max_value,
        })
      : null);

  const commit = async () => {
    setTouched(true);
    if (!valid || submittedDraft.current === raw) return;
    // Blur can run after the request finishes but before the saved value renders.
    submittedDraft.current = raw;
    const result = await persistence.persist({ field, value }, setting.value);
    if (result.status === "completed") {
      onSaved(result.update);
      setDraft(String(result.update.value));
    } else if (submittedDraft.current === raw) {
      submittedDraft.current = null;
    }
  };

  return (
    <FormRow>
      {desktop && (
        <FormFieldLabel
          label={label}
          description={description}
          htmlFor={id}
          descriptionId={`${id}-help`}
          feedback={error ? { severity: "error", message: error } : null}
        />
      )}
      <Box sx={formFieldControlSx}>
        <TextField
          id={id}
          label={desktop ? undefined : label}
          size={desktop ? "small" : "medium"}
          value={raw}
          onChange={(event) => {
            submittedDraft.current = null;
            setDraft(event.target.value);
            persistence.clearFieldFeedback(field);
          }}
          onFocus={restoreFocus}
          onBlur={() => void commit()}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              void commit();
            }
          }}
          disabled={pending}
          error={Boolean(error)}
          helperText={desktop ? undefined : (error ?? description)}
          sx={[formOutlinedControlSx, { width: "100%" }]}
          slotProps={{
            htmlInput: { inputMode: "numeric", "aria-describedby": `${id}-help` },
            formHelperText: { id: `${id}-help` },
            input: {
              endAdornment: (
                <SettingSaveStatusAdornment
                  pending={pending}
                  saved={persistence.isSaved(field)}
                  savingLabel={t("settings.healthMonitoring.saving")}
                  savedLabel={t("settings.healthMonitoring.saved")}
                />
              ),
            },
          }}
        />
      </Box>
    </FormRow>
  );
}

function AutoCleanupToggleField({ value, onSaved }: { value: boolean; onSaved: (update: NativeEditSettingUpdate) => void }) {
  const { t } = useTranslation();
  const desktop = useMediaQuery(useTheme().breakpoints.up("md"));
  const id = useId();
  const persistence = useSystemSettingPersistence<NativeEditSettingUpdate>(
    (update, options) => api.updateNativeEditSettings(update, options),
    (error) => getApiErrorMessage(error, t("settings.nativeEdit.saveFailed"))
  );
  const pending = persistence.isPending("auto_cleanup_enabled");
  const restoreFocus = useRestoreFocusAfterPending(pending);
  const label = t("settings.nativeEdit.auto_cleanup_enabled.label");
  const description = t("settings.nativeEdit.auto_cleanup_enabled.description");
  const error = persistence.fieldErrors["auto_cleanup_enabled"] ?? null;
  const stateLabel = value ? t("settings.healthMonitoring.fields.stateOn") : t("settings.healthMonitoring.fields.stateOff");

  const handleToggle = async (nextValue: boolean) => {
    const result = await persistence.persist({ field: "auto_cleanup_enabled", value: nextValue }, value);
    if (result.status === "completed") {
      onSaved(result.update);
    }
  };

  return (
    <FormRow>
      {desktop && (
        <FormFieldLabel
          htmlFor={id}
          label={label}
          description={description}
          descriptionId={`${id}-help`}
          feedback={error ? { severity: "error", message: error } : null}
        />
      )}
      <Box sx={{ display: "flex", flexDirection: "column", alignItems: { md: "flex-end" } }}>
        <Box sx={{ display: "inline-flex", alignItems: "center", gap: 1 }}>
          <FormControlLabel
            sx={{ m: 0 }}
            control={
              <Switch
                id={id}
                checked={value}
                disabled={pending}
                onFocus={restoreFocus}
                onChange={(event) => void handleToggle(event.target.checked)}
                slotProps={{
                  input: {
                    "aria-label": label,
                    "aria-describedby": `${id}-help`,
                  },
                }}
              />
            }
            label={desktop ? stateLabel : `${label} (${stateLabel})`}
          />
          <Box sx={{ width: 24, height: 24 }}>
            <SettingSaveStatus
              pending={pending}
              saved={persistence.isSaved("auto_cleanup_enabled")}
              savingLabel={t("settings.healthMonitoring.saving")}
              savedLabel={t("settings.healthMonitoring.saved")}
            />
          </Box>
        </Box>
        {!desktop && (
          <Typography id={`${id}-help`} variant="caption" sx={{ mt: 0.5, color: error ? "error.main" : "text.secondary" }}>
            {error ?? description}
          </Typography>
        )}
      </Box>
    </FormRow>
  );
}

export function NativeEditingSettings({ dialogSafeHeader = false }: { dialogSafeHeader?: boolean }) {
  const { t } = useTranslation();
  const [loadError, setLoadError] = useState<string | null>(null);
  const handleError = useCallback(
    (error: unknown) =>
      setLoadError(
        isApiError(error) && error.response?.status === 404
          ? t("settings.nativeEdit.updateRequired")
          : getApiErrorMessage(error, t("settings.nativeEdit.loadFailed"))
      ),
    [t]
  );
  const { data, loading, refresh, setData } = useCachedAsyncData<SettingsData>({
    cacheKey: SETTINGS_DATA_CACHE_KEYS.nativeEdit,
    load: loadSettings,
    onError: handleError,
  });

  const onSaved = (update: NativeEditSettingUpdate) => {
    setData((current) => {
      if (!current) return current;
      if (update.field === "auto_cleanup_enabled") {
        return {
          ...current,
          policy: { ...current.policy, auto_cleanup_enabled: update.value },
          fields: {
            ...current.fields,
            auto_cleanup_enabled: { ...current.fields.auto_cleanup_enabled, value: update.value, source: "database" },
          },
        };
      }
      return {
        ...current,
        policy: { ...current.policy, [update.field]: update.value },
        fields: {
          ...current.fields,
          [update.field]: { ...current.fields[update.field], value: update.value, source: "database" },
        },
      };
    });
  };

  return (
    <SettingsPage category="admin-native-edit" dialogSafeHeader={dialogSafeHeader}>
      <SettingsSectionList>
        <SettingsGroup title={t("settings.nativeEdit.group")}>
          <Typography variant="body2">{t("settings.nativeEdit.changeNote")}</Typography>
          {loadError && (
            <Alert
              severity="error"
              action={
                <Button
                  disabled={loading}
                  onClick={() => {
                    setLoadError(null);
                    void refresh(true);
                  }}
                >
                  {t("common.actions.retry")}
                </Button>
              }
            >
              {loadError}
            </Alert>
          )}
          {loading && !data && <SettingsLoadingState />}
          {data && (
            <FormSurface>
              <FormGroup edge="both">
                <AutoCleanupToggleField value={data.fields.auto_cleanup_enabled.value} onSaved={onSaved} />
                <NumericPolicyField
                  field="cleanup_retention_hours"
                  setting={data.fields.cleanup_retention_hours}
                  inactiveNote={data.policy.auto_cleanup_enabled ? null : t("settings.nativeEdit.cleanup_retention_hours.inactiveNote")}
                  onSaved={onSaved}
                />
                <NumericPolicyField field="storage_budget_gib" setting={data.fields.storage_budget_gib} onSaved={onSaved} />
              </FormGroup>
            </FormSurface>
          )}
        </SettingsGroup>
      </SettingsSectionList>
    </SettingsPage>
  );
}
