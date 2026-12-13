"""Canonical settings built from server policy and the requesting user's preferences."""

import hashlib
import json

from sqlmodel import Session

from app.core.directory_index_contract import CONTRACT_PATH
from app.core.system_setting_definitions import DirectoryIndexPolicyScope
from app.core.user_setting_definitions import DEFAULT_THEME_ID
from app.models.companion_settings import (
    CompanionLocalization,
    CompanionTheme,
    DirectoryIndexSection,
    FilesystemSearchSection,
    LocalizationSection,
    NativeEditSection,
    SectionMarker,
    SettingsMetadata,
    ThemeSection,
)
from app.models.theme import StoredTheme, ThemeDefinition
from app.models.user import User
from app.models.user_settings import CatalogLanguage
from app.services.directory_policy_grants import backend_policy_identity
from app.services.system_settings import (
    build_directory_index_settings_read,
    get_filesystem_search_policy,
    get_native_edit_policy,
)
from app.services.user_settings import build_current_user_settings_read

BUILT_IN_THEMES = {
    key: CompanionTheme.model_validate(value)
    for key, value in json.loads((CONTRACT_PATH.parent.parent / "companion-themes.json").read_text(encoding="utf-8")).items()
}


def section_digest(payload: CompanionTheme | object) -> str:
    from pydantic import BaseModel

    if not isinstance(payload, BaseModel):
        raise TypeError("Settings digest requires a validated section payload.")
    canonical = json.dumps(payload.model_dump(), sort_keys=True, separators=(",", ":"), ensure_ascii=True)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def build_settings_sections(
    user: User, session: Session, browser_language: CatalogLanguage, browser_regional_locale: str
) -> tuple[ThemeSection, LocalizationSection, DirectoryIndexSection]:
    preferences = build_current_user_settings_read(user_id=user.id, session=session)
    theme_id = preferences.appearance.theme_id
    theme = BUILT_IN_THEMES.get(theme_id)
    if theme is None:
        row = session.get(StoredTheme, theme_id)
        if row is not None and row.owner_user_id in (None, user.id):
            definition = ThemeDefinition.model_validate_json(row.definition)
            theme = CompanionTheme.model_validate(
                {"id": theme_id, "mode": definition.mode, "primary": {"main": definition.primary["main"]}}
            )
        else:
            theme = BUILT_IN_THEMES[DEFAULT_THEME_ID]
    scope = str(user.id)
    directory = build_directory_index_settings_read(DirectoryIndexPolicyScope.COMPANION, session)
    localization = CompanionLocalization(
        language=browser_language if preferences.localization.language == "browser" else preferences.localization.language,
        regional_locale=browser_regional_locale
        if preferences.localization.regional_locale == "browser"
        else preferences.localization.regional_locale,
    )
    return (
        ThemeSection(marker=section_digest(theme), user_scope=scope, payload=theme),
        LocalizationSection(marker=section_digest(localization), user_scope=scope, payload=localization),
        DirectoryIndexSection(marker=str(directory.revision), payload=directory.policy),
    )


def build_filesystem_search_section(session: Session) -> FilesystemSearchSection:
    policy = get_filesystem_search_policy(session)
    return FilesystemSearchSection(marker=section_digest(policy), payload=policy)


def build_native_edit_section(session: Session) -> NativeEditSection:
    policy = get_native_edit_policy(session)
    return NativeEditSection(marker=section_digest(policy), payload=policy)


def build_settings_metadata(
    user: User,
    session: Session,
    browser_language: CatalogLanguage,
    browser_regional_locale: str,
    *,
    include_filesystem_search: bool = False,
    include_native_edit: bool = False,
) -> SettingsMetadata:
    theme, localization, directory = build_settings_sections(user, session, browser_language, browser_regional_locale)
    filesystem_search = (
        SectionMarker.model_validate(build_filesystem_search_section(session).model_dump(exclude={"payload"}))
        if include_filesystem_search
        else None
    )
    native_edit = (
        SectionMarker.model_validate(build_native_edit_section(session).model_dump(exclude={"payload"}))
        if include_native_edit
        else None
    )
    return SettingsMetadata(
        backend_identity=backend_policy_identity(),
        theme=SectionMarker.model_validate(theme.model_dump(exclude={"payload"})),
        localization=SectionMarker.model_validate(localization.model_dump(exclude={"payload"})),
        directory_index=SectionMarker.model_validate(directory.model_dump(exclude={"payload"})),
        filesystem_search=filesystem_search,
        native_edit=native_edit,
    )
