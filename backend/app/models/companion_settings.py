"""Versioned, section-specific Companion settings delivery contract."""

from typing import Annotated, Any, ClassVar, Final, Literal

from pydantic import AfterValidator, SerializerFunctionWrapHandler, StringConstraints, model_serializer
from sqlmodel import Field

from app.core.regional_locale import MAX_REGIONAL_LOCALE_LENGTH, require_regional_locale
from app.models.system_settings import (
    DirectoryIndexPolicy,
    DirectoryPolicyGrantBinding,
    DirectoryPolicyGrantRedeem,
    FilesystemSearchPolicy,
    NativeEditPolicy,
    StrictSettingUpdate,
)
from app.models.user_settings import CatalogLanguage

SETTINGS_VERSION: Final[Literal[1]] = 1
SectionName = Literal["theme", "localization", "directory_index", "filesystem_search", "native_edit"]
RegionalLocaleTag = Annotated[str, StringConstraints(max_length=MAX_REGIONAL_LOCALE_LENGTH), AfterValidator(require_regional_locale)]


class _OmitNoneOptionalSections(StrictSettingUpdate):
    """Omit unrequested optional top-level sections without stripping nested null fields."""

    _OPTIONAL_SECTION_FIELDS: ClassVar[tuple[str, ...]] = ("filesystem_search", "native_edit")

    @model_serializer(mode="wrap")
    def _serialize_optional_sections(self, handler: SerializerFunctionWrapHandler) -> dict[str, Any]:
        data: dict[str, Any] = handler(self)
        for field_name in self._OPTIONAL_SECTION_FIELDS:
            if field_name in data and data[field_name] is None:
                del data[field_name]
        return data


class CompanionPrimaryColor(StrictSettingUpdate):
    main: str = Field(regex=r"^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$")


class CompanionTheme(StrictSettingUpdate):
    id: str = Field(min_length=1, max_length=128)
    mode: Literal["light", "dark"]
    primary: CompanionPrimaryColor


class SectionMarker(StrictSettingUpdate):
    version: Literal[1] = SETTINGS_VERSION
    marker: str
    user_scope: str | None = None


class ThemeSection(SectionMarker):
    payload: CompanionTheme


class CompanionLocalization(StrictSettingUpdate):
    language: CatalogLanguage | Literal["en-XA"]
    regional_locale: RegionalLocaleTag


class LocalizationSection(SectionMarker):
    payload: CompanionLocalization


class DirectoryIndexSection(SectionMarker):
    payload: DirectoryIndexPolicy


class FilesystemSearchSection(SectionMarker):
    payload: FilesystemSearchPolicy


class NativeEditSection(SectionMarker):
    payload: NativeEditPolicy


class SettingsMetadata(_OmitNoneOptionalSections):
    version: Literal[1] = SETTINGS_VERSION
    backend_identity: str
    theme: SectionMarker
    localization: SectionMarker
    directory_index: SectionMarker
    filesystem_search: SectionMarker | None = None
    native_edit: SectionMarker | None = None


class SettingsGrantBinding(DirectoryPolicyGrantBinding):
    version: Literal[1] = SETTINGS_VERSION
    sections: list[SectionName] = Field(default_factory=lambda: ["theme", "localization", "directory_index"], min_length=1, max_length=5)
    switch_user: bool = False


class SettingsGrantRead(SettingsMetadata):
    grant: str
    expires_in_seconds: int


class SettingsGrantRedeem(DirectoryPolicyGrantRedeem):
    version: Literal[1] = SETTINGS_VERSION


class SettingsReceipt(DirectoryPolicyGrantBinding, _OmitNoneOptionalSections):
    version: Literal[1] = SETTINGS_VERSION
    backend_identity: str
    switch_user: bool
    theme: ThemeSection | None = None
    localization: LocalizationSection | None = None
    directory_index: DirectoryIndexSection | None = None
    filesystem_search: FilesystemSearchSection | None = None
    native_edit: NativeEditSection | None = None
