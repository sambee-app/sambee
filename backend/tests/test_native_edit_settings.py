import json

import pytest

from app.core.system_setting_definitions import (
    DEFAULT_NATIVE_EDIT_AUTO_CLEANUP_ENABLED,
    DEFAULT_NATIVE_EDIT_CLEANUP_RETENTION_HOURS,
    DEFAULT_NATIVE_EDIT_STORAGE_BUDGET_GIB,
    MAX_NATIVE_EDIT_CLEANUP_RETENTION_HOURS,
    MAX_NATIVE_EDIT_STORAGE_BUDGET_GIB,
    MIN_NATIVE_EDIT_CLEANUP_RETENTION_HOURS,
    MIN_NATIVE_EDIT_STORAGE_BUDGET_GIB,
    SystemSettingKey,
)
from app.models.system_settings import SystemSetting
from app.services.system_settings import NativeEditPolicyError, get_native_edit_policy
from tests.test_system_settings import _policy_grant_binding

URL = "/api/admin/settings/native-edit"
COMPANION_URL = "/api/admin/settings/companion"
LOCALE = {"browser_regional_locale": "en-US"}


def test_native_edit_settings_are_admin_only_and_persisted(client, session, auth_headers_admin, auth_headers_user):
    assert client.get(URL, headers=auth_headers_user).status_code == 403
    assert client.put(URL, headers=auth_headers_user, json={"field": "storage_budget_gib", "value": 64}).status_code == 403

    initial = client.get(URL, headers=auth_headers_admin)
    assert initial.status_code == 200
    body = initial.json()
    assert body["policy"] == {
        "storage_budget_gib": DEFAULT_NATIVE_EDIT_STORAGE_BUDGET_GIB,
        "auto_cleanup_enabled": DEFAULT_NATIVE_EDIT_AUTO_CLEANUP_ENABLED,
        "cleanup_retention_hours": DEFAULT_NATIVE_EDIT_CLEANUP_RETENTION_HOURS,
    }
    assert body["fields"]["storage_budget_gib"] == {
        "value": DEFAULT_NATIVE_EDIT_STORAGE_BUDGET_GIB,
        "default_value": DEFAULT_NATIVE_EDIT_STORAGE_BUDGET_GIB,
        "min_value": MIN_NATIVE_EDIT_STORAGE_BUDGET_GIB,
        "max_value": MAX_NATIVE_EDIT_STORAGE_BUDGET_GIB,
        "source": "default",
    }
    assert body["fields"]["auto_cleanup_enabled"] == {
        "value": DEFAULT_NATIVE_EDIT_AUTO_CLEANUP_ENABLED,
        "default_value": DEFAULT_NATIVE_EDIT_AUTO_CLEANUP_ENABLED,
        "source": "default",
    }
    assert body["fields"]["cleanup_retention_hours"] == {
        "value": DEFAULT_NATIVE_EDIT_CLEANUP_RETENTION_HOURS,
        "default_value": DEFAULT_NATIVE_EDIT_CLEANUP_RETENTION_HOURS,
        "min_value": MIN_NATIVE_EDIT_CLEANUP_RETENTION_HOURS,
        "max_value": MAX_NATIVE_EDIT_CLEANUP_RETENTION_HOURS,
        "source": "default",
    }

    snapshot = get_native_edit_policy(session)
    for field, value in (
        ("storage_budget_gib", 64),
        ("auto_cleanup_enabled", False),
        ("cleanup_retention_hours", 24),
    ):
        response = client.put(URL, headers=auth_headers_admin, json={"field": field, "value": value})
        assert response.status_code == 200
        assert response.json() == {"field": field, "value": value}

    current = client.get(URL, headers=auth_headers_admin).json()
    assert current["policy"] == {
        "storage_budget_gib": 64,
        "auto_cleanup_enabled": False,
        "cleanup_retention_hours": 24,
    }
    assert all(field["source"] == "database" for field in current["fields"].values())
    assert get_native_edit_policy(session).model_dump() == current["policy"]
    assert snapshot.model_dump() == body["policy"]
    row = session.get(SystemSetting, SystemSettingKey.NATIVE_EDIT_POLICY.value)
    assert row is not None
    assert json.loads(row.value) == current["policy"]


def test_native_edit_policy_validates_bounds_and_strict_types(client, auth_headers_admin):
    for field, minimum, maximum in (
        ("storage_budget_gib", MIN_NATIVE_EDIT_STORAGE_BUDGET_GIB, MAX_NATIVE_EDIT_STORAGE_BUDGET_GIB),
        ("cleanup_retention_hours", MIN_NATIVE_EDIT_CLEANUP_RETENTION_HOURS, MAX_NATIVE_EDIT_CLEANUP_RETENTION_HOURS),
    ):
        for invalid in (minimum - 1, maximum + 1, True, False, 1.5, "8", None):
            assert client.put(URL, headers=auth_headers_admin, json={"field": field, "value": invalid}).status_code == 422
        for valid in (minimum, maximum):
            assert client.put(URL, headers=auth_headers_admin, json={"field": field, "value": valid}).status_code == 200

    for invalid_bool in (0, 1, "true", "false", None):
        assert client.put(URL, headers=auth_headers_admin, json={"field": "auto_cleanup_enabled", "value": invalid_bool}).status_code == 422
    for valid_bool in (False, True):
        assert client.put(URL, headers=auth_headers_admin, json={"field": "auto_cleanup_enabled", "value": valid_bool}).status_code == 200

    assert client.put(URL, headers=auth_headers_admin, json={"field": "storage_budget_gib", "value": 32, "extra": 1}).status_code == 422
    assert client.put(URL, headers=auth_headers_admin, json={"field": "other", "value": 1}).status_code == 422


@pytest.mark.parametrize(
    "invalid",
    [
        '{"storage_budget_gib": true}',
        '{"storage_budget_gib": 0}',
        '{"storage_budget_gib": 4097}',
        '{"auto_cleanup_enabled": 1}',
        '{"cleanup_retention_hours": 721}',
        '{"extra": 1}',
        "[]",
        "not-json",
    ],
)
def test_invalid_stored_native_edit_policy_fails_closed(session, invalid):
    session.add(SystemSetting(key=SystemSettingKey.NATIVE_EDIT_POLICY.value, value=invalid))
    session.commit()
    with pytest.raises(NativeEditPolicyError, match="Stored native editing policy is invalid"):
        get_native_edit_policy(session)


def test_invalid_stored_native_edit_policy_reports_actionable_error(client, session, auth_headers_admin, auth_headers_user):
    session.add(SystemSetting(key=SystemSettingKey.NATIVE_EDIT_POLICY.value, value='{"cleanup_retention_hours": false}'))
    session.commit()
    response = client.get(URL, headers=auth_headers_admin)
    assert response.status_code == 503
    assert "native_edit.policy database entry" in response.json()["detail"]
    response = client.get(COMPANION_URL, headers=auth_headers_user, params={**LOCALE, "include_native_edit": "true"})
    assert response.status_code == 503
    # Older Companions that do not request native_edit remain unaffected.
    assert client.get(COMPANION_URL, headers=auth_headers_user, params=LOCALE).status_code == 200


def test_companion_native_edit_opt_in_delivery_and_stale_grants(client, auth_headers_admin, auth_headers_user):
    headers = {**auth_headers_user, "Origin": "https://sambee.example"}

    # Legacy metadata omits both optional sections while preserving user_scope: null inside SectionMarker.
    legacy = client.get(COMPANION_URL, headers=headers, params=LOCALE).json()
    assert "native_edit" not in legacy
    assert "filesystem_search" not in legacy
    assert "user_scope" in legacy["directory_index"] and legacy["directory_index"]["user_scope"] is None

    # Opt-in native_edit only.
    extended = client.get(COMPANION_URL, headers=headers, params={**LOCALE, "include_native_edit": "true"}).json()
    assert "filesystem_search" not in extended
    marker = extended["native_edit"]
    assert "user_scope" in marker and marker["user_scope"] is None

    binding = {**_policy_grant_binding(), "version": 1, "sections": ["native_edit"]}
    issued = client.post(f"{COMPANION_URL}/grants", headers=headers, params=LOCALE, json=binding)
    assert issued.status_code == 200
    issued_body = issued.json()
    assert issued_body["native_edit"] == marker
    assert "filesystem_search" not in issued_body
    redeem = {key: value for key, value in binding.items() if key != "sections"}
    response = client.post(f"{COMPANION_URL}/grants/redeem", json={**redeem, "grant": issued_body["grant"]})
    assert response.status_code == 200
    receipt = response.json()
    assert "filesystem_search" not in receipt
    assert receipt["native_edit"] == {
        **marker,
        "payload": {
            "storage_budget_gib": DEFAULT_NATIVE_EDIT_STORAGE_BUDGET_GIB,
            "auto_cleanup_enabled": DEFAULT_NATIVE_EDIT_AUTO_CLEANUP_ENABLED,
            "cleanup_retention_hours": DEFAULT_NATIVE_EDIT_CLEANUP_RETENTION_HOURS,
        },
    }

    # Mid-delivery change causes 409 conflict.
    issued = client.post(f"{COMPANION_URL}/grants", headers=headers, params=LOCALE, json=binding).json()
    assert client.put(URL, headers=auth_headers_admin, json={"field": "cleanup_retention_hours", "value": 12}).status_code == 200
    assert client.post(f"{COMPANION_URL}/grants/redeem", json={**redeem, "grant": issued["grant"]}).status_code == 409
    updated = client.get(COMPANION_URL, headers=headers, params={**LOCALE, "include_native_edit": "true"}).json()
    assert updated["native_edit"]["marker"] != marker["marker"]

    # Unselected section never appears in grant or receipt and does not invalidate unrelated grants.
    binding["sections"] = ["theme"]
    issued = client.post(f"{COMPANION_URL}/grants", headers=headers, params=LOCALE, json=binding).json()
    assert "native_edit" not in issued
    assert client.put(URL, headers=auth_headers_admin, json={"field": "auto_cleanup_enabled", "value": False}).status_code == 200
    response = client.post(f"{COMPANION_URL}/grants/redeem", json={**redeem, "grant": issued["grant"]})
    assert response.status_code == 200
    assert "native_edit" not in response.json()

    # All 5 sections together work cleanly.
    both_meta = client.get(
        COMPANION_URL,
        headers=headers,
        params={**LOCALE, "include_filesystem_search": "true", "include_native_edit": "true"},
    ).json()
    assert "filesystem_search" in both_meta
    assert "native_edit" in both_meta
    all_binding = {
        **_policy_grant_binding(),
        "version": 1,
        "sections": ["theme", "localization", "directory_index", "filesystem_search", "native_edit"],
    }
    issued_all = client.post(f"{COMPANION_URL}/grants", headers=headers, params=LOCALE, json=all_binding)
    assert issued_all.status_code == 200
    assert issued_all.json()["filesystem_search"] == both_meta["filesystem_search"]
    assert issued_all.json()["native_edit"] == both_meta["native_edit"]
    redeem_all = {key: value for key, value in all_binding.items() if key != "sections"}
    redeemed_all = client.post(f"{COMPANION_URL}/grants/redeem", json={**redeem_all, "grant": issued_all.json()["grant"]})
    assert redeemed_all.status_code == 200
    all_receipt = redeemed_all.json()
    assert all_receipt["native_edit"]["payload"] == {
        "storage_budget_gib": DEFAULT_NATIVE_EDIT_STORAGE_BUDGET_GIB,
        "auto_cleanup_enabled": False,
        "cleanup_retention_hours": 12,
    }
    assert all_receipt["filesystem_search"]["marker"] == both_meta["filesystem_search"]["marker"]
