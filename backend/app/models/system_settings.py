from __future__ import annotations

import ipaddress
import uuid
from datetime import datetime, timezone
from enum import StrEnum
from typing import Annotated, Literal, Optional

from pydantic import StringConstraints, field_validator, model_validator
from sqlmodel import Field, SQLModel
from sqlmodel._compat import SQLModelConfig

from app.core.directory_index_contract import (
    CONTRACT_VERSION,
    DIRECTORY_INDEX_CONTRACT,
    MAX_DIRECTORY_POLICY_CHALLENGE_BYTES,
    MAX_DIRECTORY_POLICY_ORIGIN_BYTES,
    MAX_DIRECTORY_POLICY_TOKEN_BYTES,
    MAX_WIRE_INTEGER,
    MIN_DIRECTORY_POLICY_CHALLENGE_BYTES,
    POLICY_FIELDS,
)
from app.core.filesystem_search_policy import POLICY_BOUNDS
from app.core.system_setting_definitions import (
    DEFAULT_NATIVE_EDIT_AUTO_CLEANUP_ENABLED,
    DEFAULT_NATIVE_EDIT_CLEANUP_RETENTION_HOURS,
    DEFAULT_NATIVE_EDIT_STORAGE_BUDGET_GIB,
    DIRECTORY_INDEX_ALL_SETTING_KEYS,
    HEALTH_MONITORING_ALL_SETTING_KEYS,
    MAX_NATIVE_EDIT_CLEANUP_RETENTION_HOURS,
    MAX_NATIVE_EDIT_STORAGE_BUDGET_GIB,
    MIN_NATIVE_EDIT_CLEANUP_RETENTION_HOURS,
    MIN_NATIVE_EDIT_STORAGE_BUDGET_GIB,
    DirectoryIndexPolicyScope,
    ImageConversionPreference,
    SystemSettingKey,
    SystemSettingSource,
)


class SystemSetting(SQLModel, table=True):
    key: str = Field(primary_key=True)
    value: str
    updated_at: datetime = Field(default_factory=lambda: datetime.now(timezone.utc))
    updated_by_user_id: Optional[uuid.UUID] = Field(default=None, foreign_key="user.id", index=True)


class IntegerSystemSettingRead(SQLModel):
    key: SystemSettingKey
    label: str
    description: str
    value: int
    source: SystemSettingSource
    default_value: int
    min_value: int
    max_value: int
    step: int


class PreprocessorAdvancedSettingsRead(SQLModel):
    max_file_size_bytes: IntegerSystemSettingRead
    timeout_seconds: IntegerSystemSettingRead


class PdfAdvancedSettingsRead(SQLModel):
    cache_quota_bytes: IntegerSystemSettingRead
    cache_inactivity_ttl_seconds: IntegerSystemSettingRead
    max_source_size_bytes: IntegerSystemSettingRead
    max_output_size_bytes: IntegerSystemSettingRead
    address_space_bytes: IntegerSystemSettingRead
    temporary_disk_bytes: IntegerSystemSettingRead
    timeout_seconds: IntegerSystemSettingRead
    cpu_time_seconds: IntegerSystemSettingRead
    max_concurrent: IntegerSystemSettingRead
    queue_wait_seconds: IntegerSystemSettingRead
    screen_derivative_enabled: IntegerSystemSettingRead
    screen_max_decoded_pixels: IntegerSystemSettingRead


class ImageConversionPreferenceRead(SQLModel):
    key: SystemSettingKey
    label: str
    description: str
    value: ImageConversionPreference
    default_value: ImageConversionPreference
    source: SystemSettingSource


class AdvancedSystemSettingsRead(SQLModel):
    image_conversion_preference: ImageConversionPreferenceRead
    image_conversion_threshold_bytes: IntegerSystemSettingRead
    preprocessors: dict[str, PreprocessorAdvancedSettingsRead]
    pdf: PdfAdvancedSettingsRead
    temporary_archive_download_size_bytes: IntegerSystemSettingRead


class SmbAuthenticationMode(StrEnum):
    NEGOTIATE = "negotiate"
    KERBEROS_REQUIRED = "kerberos_required"


class SmbEncryptionMode(StrEnum):
    SIGNING_ONLY = "signing_only"
    ENCRYPTION_REQUIRED = "encryption_required"


class SmbPolicySettings(SQLModel):
    """Validated, administrator-managed policy for all SMB backends."""

    authentication_mode: SmbAuthenticationMode = SmbAuthenticationMode.NEGOTIATE
    encryption_mode: SmbEncryptionMode = SmbEncryptionMode.SIGNING_ONLY
    connection_timeout_seconds: int = Field(default=30, ge=5, le=120)


class SmbSettingsRead(SQLModel):
    read_chunk_size_bytes: IntegerSystemSettingRead
    policy: SmbPolicySettings
    domain_controller_primary: str = ""
    domain_controller_secondary: str = ""
    require_signing: bool = True
    require_encryption: bool = False


class StrictSettingUpdate(SQLModel):
    model_config = SQLModelConfig(extra="forbid")


class FilesystemSearchPolicy(StrictSettingUpdate):
    concurrent_searches: int = Field(
        default=POLICY_BOUNDS["concurrent_searches"].default,
        ge=POLICY_BOUNDS["concurrent_searches"].minimum,
        le=POLICY_BOUNDS["concurrent_searches"].maximum,
    )
    max_seconds: int = Field(
        default=POLICY_BOUNDS["max_seconds"].default,
        ge=POLICY_BOUNDS["max_seconds"].minimum,
        le=POLICY_BOUNDS["max_seconds"].maximum,
    )
    max_results: int = Field(
        default=POLICY_BOUNDS["max_results"].default,
        ge=POLICY_BOUNDS["max_results"].minimum,
        le=POLICY_BOUNDS["max_results"].maximum,
    )

    @field_validator("concurrent_searches", "max_seconds", "max_results", mode="before")
    @classmethod
    def validate_integer(cls, value: object) -> int:
        if type(value) is not int:
            raise ValueError("File-system search policy values must be integers.")
        return value


class FilesystemSearchFieldRead(SQLModel):
    value: int
    default_value: int
    min_value: int
    max_value: int
    source: SystemSettingSource


class FilesystemSearchSettingsRead(SQLModel):
    policy: FilesystemSearchPolicy
    fields: dict[str, FilesystemSearchFieldRead]


class FilesystemSearchSettingUpdate(StrictSettingUpdate):
    field: Literal["concurrent_searches", "max_seconds", "max_results"]
    value: int

    @field_validator("value", mode="before")
    @classmethod
    def validate_integer(cls, value: object) -> int:
        return FilesystemSearchPolicy.validate_integer(value)

    @model_validator(mode="after")
    def validate_bounds(self) -> "FilesystemSearchSettingUpdate":
        bound = POLICY_BOUNDS[self.field]
        if not bound.minimum <= self.value <= bound.maximum:
            raise ValueError(f"{self.field} must be between {bound.minimum} and {bound.maximum}.")
        return self


class NativeEditPolicy(StrictSettingUpdate):
    storage_budget_gib: int = Field(
        default=DEFAULT_NATIVE_EDIT_STORAGE_BUDGET_GIB,
        ge=MIN_NATIVE_EDIT_STORAGE_BUDGET_GIB,
        le=MAX_NATIVE_EDIT_STORAGE_BUDGET_GIB,
    )
    auto_cleanup_enabled: bool = Field(default=DEFAULT_NATIVE_EDIT_AUTO_CLEANUP_ENABLED)
    cleanup_retention_hours: int = Field(
        default=DEFAULT_NATIVE_EDIT_CLEANUP_RETENTION_HOURS,
        ge=MIN_NATIVE_EDIT_CLEANUP_RETENTION_HOURS,
        le=MAX_NATIVE_EDIT_CLEANUP_RETENTION_HOURS,
    )

    @field_validator("storage_budget_gib", "cleanup_retention_hours", mode="before")
    @classmethod
    def validate_integer(cls, value: object) -> int:
        if type(value) is not int:
            raise ValueError("Native editing numeric policy values must be integers.")
        return value

    @field_validator("auto_cleanup_enabled", mode="before")
    @classmethod
    def validate_boolean(cls, value: object) -> bool:
        if type(value) is not bool:
            raise ValueError("Native editing boolean policy values must be booleans.")
        return value


class NativeEditIntegerFieldRead(SQLModel):
    value: int
    default_value: int
    min_value: int
    max_value: int
    source: SystemSettingSource


class NativeEditBooleanFieldRead(SQLModel):
    value: bool
    default_value: bool
    source: SystemSettingSource


class NativeEditSettingsFieldsRead(SQLModel):
    storage_budget_gib: NativeEditIntegerFieldRead
    auto_cleanup_enabled: NativeEditBooleanFieldRead
    cleanup_retention_hours: NativeEditIntegerFieldRead


class NativeEditSettingsRead(SQLModel):
    policy: NativeEditPolicy
    fields: NativeEditSettingsFieldsRead


class NativeEditStorageBudgetUpdate(StrictSettingUpdate):
    field: Literal["storage_budget_gib"]
    value: int = Field(ge=MIN_NATIVE_EDIT_STORAGE_BUDGET_GIB, le=MAX_NATIVE_EDIT_STORAGE_BUDGET_GIB)

    @field_validator("value", mode="before")
    @classmethod
    def validate_integer(cls, value: object) -> int:
        return NativeEditPolicy.validate_integer(value)


class NativeEditAutoCleanupEnabledUpdate(StrictSettingUpdate):
    field: Literal["auto_cleanup_enabled"]
    value: bool

    @field_validator("value", mode="before")
    @classmethod
    def validate_boolean(cls, value: object) -> bool:
        return NativeEditPolicy.validate_boolean(value)


class NativeEditCleanupRetentionHoursUpdate(StrictSettingUpdate):
    field: Literal["cleanup_retention_hours"]
    value: int = Field(ge=MIN_NATIVE_EDIT_CLEANUP_RETENTION_HOURS, le=MAX_NATIVE_EDIT_CLEANUP_RETENTION_HOURS)

    @field_validator("value", mode="before")
    @classmethod
    def validate_integer(cls, value: object) -> int:
        return NativeEditPolicy.validate_integer(value)


NativeEditSettingUpdate = Annotated[
    NativeEditStorageBudgetUpdate | NativeEditAutoCleanupEnabledUpdate | NativeEditCleanupRetentionHoursUpdate,
    Field(discriminator="field"),
]


class DirectoryIndexPolicy(StrictSettingUpdate):
    version: Literal[1] = CONTRACT_VERSION
    disk_budget_bytes: int = Field(
        default=DIRECTORY_INDEX_CONTRACT.policy["disk_budget_bytes"].default,
        ge=DIRECTORY_INDEX_CONTRACT.policy["disk_budget_bytes"].minimum,
        le=DIRECTORY_INDEX_CONTRACT.policy["disk_budget_bytes"].maximum,
    )
    inactive_retention_seconds: int = Field(
        default=DIRECTORY_INDEX_CONTRACT.policy["inactive_retention_seconds"].default,
        ge=DIRECTORY_INDEX_CONTRACT.policy["inactive_retention_seconds"].minimum,
        le=DIRECTORY_INDEX_CONTRACT.policy["inactive_retention_seconds"].maximum,
    )
    monitoring_retention_seconds: int = Field(
        default=DIRECTORY_INDEX_CONTRACT.policy["monitoring_retention_seconds"].default,
        ge=DIRECTORY_INDEX_CONTRACT.policy["monitoring_retention_seconds"].minimum,
        le=DIRECTORY_INDEX_CONTRACT.policy["monitoring_retention_seconds"].maximum,
    )
    max_retained_inactive_sources: int = Field(
        default=DIRECTORY_INDEX_CONTRACT.policy["max_retained_inactive_sources"].default,
        ge=DIRECTORY_INDEX_CONTRACT.policy["max_retained_inactive_sources"].minimum,
        le=DIRECTORY_INDEX_CONTRACT.policy["max_retained_inactive_sources"].maximum,
    )
    page_cache_kib: int = Field(
        default=DIRECTORY_INDEX_CONTRACT.policy["page_cache_kib"].default,
        ge=DIRECTORY_INDEX_CONTRACT.policy["page_cache_kib"].minimum,
        le=DIRECTORY_INDEX_CONTRACT.policy["page_cache_kib"].maximum,
    )
    healthy_verification_seconds: int = Field(
        default=DIRECTORY_INDEX_CONTRACT.policy["healthy_verification_seconds"].default,
        ge=DIRECTORY_INDEX_CONTRACT.policy["healthy_verification_seconds"].minimum,
        le=DIRECTORY_INDEX_CONTRACT.policy["healthy_verification_seconds"].maximum,
    )
    degraded_verification_seconds: int = Field(
        default=DIRECTORY_INDEX_CONTRACT.policy["degraded_verification_seconds"].default,
        ge=DIRECTORY_INDEX_CONTRACT.policy["degraded_verification_seconds"].minimum,
        le=DIRECTORY_INDEX_CONTRACT.policy["degraded_verification_seconds"].maximum,
    )

    @field_validator("version", *POLICY_FIELDS, mode="before")
    @classmethod
    def validate_integer_value(cls, value: object) -> int:
        if type(value) is not int:
            raise ValueError("Directory-index policy values must be integers, not booleans, text, or fractions.")
        return value

    def effective_verification_seconds(self, *, degraded: bool) -> int:
        return min(self.degraded_verification_seconds, self.healthy_verification_seconds) if degraded else self.healthy_verification_seconds


class DirectoryIndexSettingsRead(SQLModel):
    scope: DirectoryIndexPolicyScope
    policy: DirectoryIndexPolicy
    backend_identity: str = Field(min_length=64, max_length=64)
    revision: int = Field(ge=0, le=MAX_WIRE_INTEGER)
    fields: dict[str, IntegerSystemSettingRead]


class DirectoryIndexSettingUpdate(StrictSettingUpdate):
    field: Literal[
        "disk_budget_bytes",
        "inactive_retention_seconds",
        "monitoring_retention_seconds",
        "max_retained_inactive_sources",
        "page_cache_kib",
        "healthy_verification_seconds",
        "degraded_verification_seconds",
    ]
    value: int

    @field_validator("value", mode="before")
    @classmethod
    def validate_integer_value(cls, value: object) -> int:
        return DirectoryIndexPolicy.validate_integer_value(value)

    @model_validator(mode="after")
    def validate_supported_value(self) -> "DirectoryIndexSettingUpdate":
        DIRECTORY_INDEX_CONTRACT.policy[self.field].validate(self.value)
        return self


class AdvancedSystemSettingUpdate(StrictSettingUpdate):
    field: SystemSettingKey
    value: int

    @model_validator(mode="after")
    def validate_supported_field(self) -> "AdvancedSystemSettingUpdate":
        from app.core.system_setting_definitions import SYSTEM_SETTING_DEFINITIONS

        if (
            self.field not in SYSTEM_SETTING_DEFINITIONS
            or self.field is SystemSettingKey.SMB_READ_CHUNK_SIZE_BYTES
            or self.field in DIRECTORY_INDEX_ALL_SETTING_KEYS
            or self.field in HEALTH_MONITORING_ALL_SETTING_KEYS
        ):
            raise ValueError("Field is not an editable advanced system setting")
        return self


class ImageConversionPreferenceUpdate(StrictSettingUpdate):
    field: Literal["image_viewer.conversion_preference"]
    value: ImageConversionPreference


class SmbReadChunkSizeUpdate(StrictSettingUpdate):
    field: Literal["read_chunk_size_bytes"]
    value: int


class SmbAuthenticationModeUpdate(StrictSettingUpdate):
    field: Literal["authentication_mode"]
    value: SmbAuthenticationMode


class SmbEncryptionModeUpdate(StrictSettingUpdate):
    field: Literal["encryption_mode"]
    value: SmbEncryptionMode


class SmbConnectionTimeoutUpdate(StrictSettingUpdate):
    field: Literal["connection_timeout_seconds"]
    value: int


class SmbDomainControllerPrimaryUpdate(StrictSettingUpdate):
    field: Literal["domain_controller_primary"]
    value: str = Field(default="", max_length=253)


class SmbDomainControllerSecondaryUpdate(StrictSettingUpdate):
    field: Literal["domain_controller_secondary"]
    value: str = Field(default="", max_length=253)


SmbSettingsUpdate = Annotated[
    SmbReadChunkSizeUpdate
    | SmbAuthenticationModeUpdate
    | SmbEncryptionModeUpdate
    | SmbConnectionTimeoutUpdate
    | SmbDomainControllerPrimaryUpdate
    | SmbDomainControllerSecondaryUpdate,
    Field(discriminator="field"),
]
SmbSettingsUpdateResult = SmbSettingsUpdate


class PreprocessorAdvancedSettingsUpdate(SQLModel):
    max_file_size_bytes: Optional[int] = None
    timeout_seconds: Optional[int] = None


class AdvancedSystemSettingsPreprocessorsUpdate(SQLModel):
    imagemagick: Optional[PreprocessorAdvancedSettingsUpdate] = None


class PdfAdvancedSettingsUpdate(SQLModel):
    cache_quota_bytes: Optional[int] = None
    cache_inactivity_ttl_seconds: Optional[int] = None
    max_source_size_bytes: Optional[int] = None
    max_output_size_bytes: Optional[int] = None
    address_space_bytes: Optional[int] = None
    temporary_disk_bytes: Optional[int] = None
    timeout_seconds: Optional[int] = None
    cpu_time_seconds: Optional[int] = None
    max_concurrent: Optional[int] = None
    queue_wait_seconds: Optional[int] = None
    screen_derivative_enabled: Optional[int] = None
    screen_max_decoded_pixels: Optional[int] = None


class AdvancedSystemSettingsUpdate(SQLModel):
    preprocessors: Optional[AdvancedSystemSettingsPreprocessorsUpdate] = None
    pdf: Optional[PdfAdvancedSettingsUpdate] = None
    reset_keys: list[SystemSettingKey] = Field(default_factory=list)


FILE_SEARCH_POLICY_MAX_BYTES = 65_536
FILE_SEARCH_EXTENSION_MAX_LENGTH = 255


class FileSearchSettings(SQLModel):
    retention_limit: int = Field(default=200, ge=0, le=500)
    result_limit: int = Field(default=10, ge=1, le=50)
    excluded_categories: set[str] = Field(default_factory=lambda: {"images", "temporary_backup"})
    excluded_extensions: set[str] = Field(default_factory=set)

    @field_validator("excluded_categories")
    @classmethod
    def validate_categories(cls, value: set[str]) -> set[str]:
        unsupported = value.difference({"images", "temporary_backup"})
        if unsupported:
            raise ValueError(f"Unsupported file-search exclusion categories: {', '.join(sorted(unsupported))}")
        return value

    @field_validator("excluded_extensions")
    @classmethod
    def normalize_extensions(cls, value: set[str]) -> set[str]:
        normalized: set[str] = set()
        for extension in value:
            candidate = extension.strip().lower()
            if not candidate:
                continue
            if any(character in candidate for character in "*?[]{}") or "/" in candidate or "\\" in candidate:
                raise ValueError("File-search exclusions must be literal extensions, not glob patterns")
            candidate = candidate if candidate.startswith(".") else f".{candidate}"
            if len(candidate) > FILE_SEARCH_EXTENSION_MAX_LENGTH or candidate == ".":
                raise ValueError("File-search extension is invalid or too long")
            normalized.add(candidate)
        return normalized

    @model_validator(mode="after")
    def validate_serialized_size(self) -> "FileSearchSettings":
        if len(self.model_dump_json().encode("utf-8")) > FILE_SEARCH_POLICY_MAX_BYTES:
            raise ValueError("File-search policy is too large")
        return self


class DirectoryPolicyGrantBinding(StrictSettingUpdate):
    """The native challenge and consent origin, never a browser policy payload."""

    companion_id: uuid.UUID
    challenge: Annotated[
        str,
        StringConstraints(
            min_length=MIN_DIRECTORY_POLICY_CHALLENGE_BYTES, max_length=MAX_DIRECTORY_POLICY_CHALLENGE_BYTES, pattern=r"^[A-Za-z0-9_-]+$"
        ),
    ]
    origin: str = Field(max_length=MAX_DIRECTORY_POLICY_ORIGIN_BYTES)

    @field_validator("origin")
    @classmethod
    def validate_origin(cls, value: str) -> str:
        from pydantic import HttpUrl

        parsed = HttpUrl(value)
        host = (parsed.host or "").strip("[]")
        try:
            loopback = ipaddress.ip_address(host).is_loopback
        except ValueError:
            loopback = host.lower() == "localhost"
        if parsed.scheme != "https" and not (parsed.scheme == "http" and loopback):
            raise ValueError("Policy origin must use HTTPS, or HTTP on a loopback host.")
        if parsed.username or parsed.password or parsed.query or parsed.fragment or parsed.path not in (None, "/"):
            raise ValueError("Policy origin must contain only the scheme, host and optional port.")
        canonical = str(parsed).rstrip("/")
        for origin in (value, canonical):
            try:
                encoded = origin.encode("utf-8")
            except UnicodeEncodeError:
                raise ValueError("Policy origin must contain valid Unicode text.") from None
            if len(encoded) > MAX_DIRECTORY_POLICY_ORIGIN_BYTES:
                raise ValueError(f"Policy origin must contain at most {MAX_DIRECTORY_POLICY_ORIGIN_BYTES} UTF-8 bytes.")
        return canonical


class DirectoryPolicyGrantRedeem(DirectoryPolicyGrantBinding):
    grant: str = Field(min_length=1, max_length=MAX_DIRECTORY_POLICY_TOKEN_BYTES)


class DirectoryPolicyGrantRead(StrictSettingUpdate):
    grant: str
    expires_in_seconds: int
    revision: int
    backend_identity: str


class DirectoryPolicyGrantReceipt(DirectoryPolicyGrantBinding):
    version: Literal[1] = 1
    backend_identity: str
    revision: int = Field(ge=0)
    policy: DirectoryIndexPolicy


class FileSearchSettingsRead(SQLModel):
    settings: FileSearchSettings
    source: SystemSettingSource


class FileSearchRetentionLimitUpdate(StrictSettingUpdate):
    field: Literal["retention_limit"]
    value: int


class FileSearchResultLimitUpdate(StrictSettingUpdate):
    field: Literal["result_limit"]
    value: int


class FileSearchExcludedCategoriesUpdate(StrictSettingUpdate):
    field: Literal["excluded_categories"]
    value: set[str]


class FileSearchExcludedExtensionsUpdate(StrictSettingUpdate):
    field: Literal["excluded_extensions"]
    value: set[str]


FileSearchSettingsUpdate = Annotated[
    FileSearchRetentionLimitUpdate | FileSearchResultLimitUpdate | FileSearchExcludedCategoriesUpdate | FileSearchExcludedExtensionsUpdate,
    Field(discriminator="field"),
]
FileSearchSettingsUpdateResult = FileSearchSettingsUpdate


class NetworkSettingsRead(SQLModel):
    public_url: str
    trusted_proxy_cidrs: list[str]


class NetworkPublicUrlUpdate(StrictSettingUpdate):
    field: Literal["public_url"]
    value: str = Field(max_length=2048)


class NetworkTrustedProxyCidrsUpdate(StrictSettingUpdate):
    field: Literal["trusted_proxy_cidrs"]
    value: list[str] = Field(default_factory=list, max_length=100)


NetworkSettingsUpdate = Annotated[NetworkPublicUrlUpdate | NetworkTrustedProxyCidrsUpdate, Field(discriminator="field")]
NetworkSettingsUpdateResult = NetworkSettingsUpdate


class AboutSettingsRead(SQLModel):
    version: str
    build_time: str
    git_commit: str
    started_at: datetime
    architecture: str
    logical_cpu_count: Optional[int] = None
    memory_bytes: Optional[int] = None
    python_runtime: str


class PublicSupportReportRead(SQLModel):
    content: str
