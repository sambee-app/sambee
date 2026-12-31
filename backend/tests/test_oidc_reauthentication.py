"""Tests for when Sambee forces a new IdP sign-in and when it reuses the IdP's SSO session."""

import hashlib
import uuid
from datetime import datetime, timedelta, timezone
from urllib.parse import parse_qs, urlsplit

import pytest
from fastapi.testclient import TestClient
from sqlmodel import Session, col, select

import app.api.auth as auth_module
from app.core.security import build_user_access_token
from app.models.audit import AuditEvent
from app.models.oidc import OidcBrowserSession, OidcBrowserSessionStatus, OidcProviderConfiguration, SignInMode
from app.models.user import User
from app.services.audit import AuditEventName
from app.services.oidc_browser_session import OIDC_BROWSER_SESSION_COOKIE_NAME, USER_REVOKED_SESSION_REASON, build_cookie_value
from app.services.oidc_client import NormalizedOidcClaims, OidcProviderMetadata, ValidatedOidcTokenSet
from app.services.oidc_configuration import get_oidc_secret_cipher

ISSUER_URL = "https://idp.example.test"
BROWSER_SECRET = "browser-secret"
MAX_AGE_DAYS = 2
EXPECTED_MAX_AGE = str(int(timedelta(days=MAX_AGE_DAYS).total_seconds()))


@pytest.fixture
def configuration(session: Session, monkeypatch: pytest.MonkeyPatch) -> OidcProviderConfiguration:
    """Activate OIDC with a provider that is never contacted over the network."""

    provider = OidcProviderConfiguration(
        display_name="IdP",
        issuer_url=ISSUER_URL,
        client_id="sambee",
        encrypted_client_secret=get_oidc_secret_cipher().encrypt("secret"),
        sign_in_mode=SignInMode.OIDC_ONLY,
        interactive_reauthentication_max_age_days=MAX_AGE_DAYS,
    )
    session.add(provider)
    session.commit()

    async def metadata(*_args: object, **_kwargs: object) -> tuple[OidcProviderMetadata, dict[str, object]]:
        return (
            OidcProviderMetadata(
                issuer=ISSUER_URL,
                authorization_endpoint=f"{ISSUER_URL}/authorize",
                token_endpoint=f"{ISSUER_URL}/token",
                jwks_uri=f"{ISSUER_URL}/jwks",
                userinfo_endpoint=None,
                id_token_signing_alg_values_supported=("RS256",),
                scopes_supported=("openid",),
            ),
            {},
        )

    monkeypatch.setattr(auth_module, "load_provider_metadata", metadata)
    monkeypatch.setattr(auth_module, "derive_oidc_redirect_uri", lambda _url: "http://testserver/api/auth/oidc/callback")
    monkeypatch.setattr(auth_module, "get_effective_authentication_mode", lambda _session: SignInMode.OIDC_ONLY)
    return provider


def _add_browser_session(
    session: Session,
    configuration: OidcProviderConfiguration,
    user: User,
    *,
    status: OidcBrowserSessionStatus = OidcBrowserSessionStatus.ACTIVE,
    reason: str | None = None,
    authenticated_days_ago: int = 0,
) -> OidcBrowserSession:
    now = datetime.now(timezone.utc)
    browser_session = OidcBrowserSession(
        user_id=user.id,
        user_token_version=user.token_version,
        provider_configuration_id=configuration.id,
        configuration_revision=configuration.session_validation_revision,
        identity_mapping_revision=configuration.identity_mapping_revision,
        issuer=ISSUER_URL,
        subject="subject",
        secret_hash=hashlib.sha256(BROWSER_SECRET.encode("ascii")).hexdigest(),
        encrypted_refresh_token="encrypted",
        status=status,
        revocation_reason=reason,
        authenticated_at=now - timedelta(days=authenticated_days_ago),
        absolute_expires_at=now + timedelta(days=1),
    )
    session.add(browser_session)
    session.commit()
    return browser_session


def _use_browser_session(client: TestClient, browser_session: OidcBrowserSession) -> None:
    client.cookies.set(OIDC_BROWSER_SESSION_COOKIE_NAME, build_cookie_value(browser_session.id, BROWSER_SECRET))


def _authorization_query(client: TestClient) -> dict[str, list[str]]:
    response = client.get("/api/auth/oidc/authorize", follow_redirects=False)
    assert response.status_code == 303
    assert response.headers["location"].startswith(f"{ISSUER_URL}/authorize?")
    return parse_qs(urlsplit(response.headers["location"]).query)


def _finish_idp_sign_in(
    client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
    user: User,
    *,
    state: str,
    authenticated_at: datetime,
) -> str:
    """Return the location to which Sambee sends the browser after the IdP callback."""

    async def token_set(*_args: object, **_kwargs: object) -> ValidatedOidcTokenSet:
        return ValidatedOidcTokenSet(
            claims=NormalizedOidcClaims(issuer=ISSUER_URL, subject="subject", username=user.username, groups=(), name=None, email=None),
            authenticated_at=int(authenticated_at.timestamp()),
            provider_access_token=None,
            refresh_token=None,
        )

    monkeypatch.setattr(auth_module, "exchange_and_validate_callback", token_set)
    monkeypatch.setattr(auth_module, "resolve_or_provision_oidc_user", lambda *_args, **_kwargs: user)
    client.cookies.set(auth_module._oidc_login_flow_cookie_name(state), state)
    response = client.get("/api/auth/oidc/callback", params={"state": state, "code": "code"}, follow_redirects=False)
    assert response.status_code == 303
    return response.headers["location"]


def test_first_sign_in_reuses_idp_session(client: TestClient, configuration: OidcProviderConfiguration) -> None:
    query = _authorization_query(client)

    assert "prompt" not in query
    assert query["max_age"] == [EXPECTED_MAX_AGE]


@pytest.mark.parametrize(
    ("status", "reason", "authenticated_days_ago"),
    [
        (OidcBrowserSessionStatus.ACTIVE, None, 0),
        (OidcBrowserSessionStatus.ACTIVE, None, MAX_AGE_DAYS + 1),
        (OidcBrowserSessionStatus.REFRESH_UNCERTAIN, "refresh_outcome_uncertain", 0),
        (OidcBrowserSessionStatus.REVOKED, "provider_refresh_rejected", 0),
        (OidcBrowserSessionStatus.REVOKED, "local_authorization_changed", 0),
    ],
)
def test_ended_session_reuses_idp_session_within_maximum_age(
    client: TestClient,
    session: Session,
    configuration: OidcProviderConfiguration,
    admin_user: User,
    status: OidcBrowserSessionStatus,
    reason: str | None,
    authenticated_days_ago: int,
) -> None:
    """The IdP enforces ``max_age``, so a session that merely ended needs no forced password."""

    _use_browser_session(
        client,
        _add_browser_session(
            session, configuration, admin_user, status=status, reason=reason, authenticated_days_ago=authenticated_days_ago
        ),
    )

    query = _authorization_query(client)

    assert "prompt" not in query
    assert query["max_age"] == [EXPECTED_MAX_AGE]


def test_browser_revoked_from_another_browser_requires_new_idp_sign_in(
    client: TestClient, session: Session, configuration: OidcProviderConfiguration, admin_user: User
) -> None:
    current_browser = _add_browser_session(session, configuration, admin_user)
    revoked_browser = _add_browser_session(session, configuration, admin_user)
    token = build_user_access_token(admin_user, oidc_browser_session_id=current_browser.id)
    _use_browser_session(client, current_browser)
    response = client.post(f"/api/auth/oidc/sessions/{revoked_browser.id}/revoke", headers={"Authorization": f"Bearer {token}"})
    assert response.json() == {"revoked_count": 1}

    _use_browser_session(client, revoked_browser)
    query = _authorization_query(client)

    assert query["prompt"] == ["login"]
    # Authelia up to 4.39.28 rejects every sign-in that requests max_age=0 (authelia/authelia#13827).
    assert query["max_age"] == [EXPECTED_MAX_AGE]


@pytest.mark.parametrize(
    ("reason", "idp_sign_in_age", "accepted"),
    [
        (USER_REVOKED_SESSION_REASON, timedelta(), True),
        (USER_REVOKED_SESSION_REASON, timedelta(minutes=10), False),
        ("provider_refresh_rejected", timedelta(minutes=10), True),
        ("provider_refresh_rejected", timedelta(days=MAX_AGE_DAYS, minutes=10), False),
    ],
)
def test_callback_enforces_required_idp_sign_in_age(
    client: TestClient,
    session: Session,
    configuration: OidcProviderConfiguration,
    admin_user: User,
    monkeypatch: pytest.MonkeyPatch,
    reason: str,
    idp_sign_in_age: timedelta,
    accepted: bool,
) -> None:
    _use_browser_session(
        client, _add_browser_session(session, configuration, admin_user, status=OidcBrowserSessionStatus.REVOKED, reason=reason)
    )
    state = _authorization_query(client)["state"][0]

    location = _finish_idp_sign_in(
        client, monkeypatch, admin_user, state=state, authenticated_at=datetime.now(timezone.utc) - idp_sign_in_age
    )

    assert location.startswith("/login/oidc/callback#grant=") is accepted


@pytest.mark.parametrize(
    ("status", "reason", "expected_reason", "expected_audit_events"),
    [
        (OidcBrowserSessionStatus.ACTIVE, None, "replaced_by_new_login", 1),
        (OidcBrowserSessionStatus.REVOKED, "provider_refresh_rejected", "provider_refresh_rejected", 0),
    ],
)
def test_new_sign_in_keeps_the_original_revocation_reason(
    client: TestClient,
    session: Session,
    configuration: OidcProviderConfiguration,
    admin_user: User,
    monkeypatch: pytest.MonkeyPatch,
    status: OidcBrowserSessionStatus,
    reason: str | None,
    expected_reason: str,
    expected_audit_events: int,
) -> None:
    previous_id: uuid.UUID = _add_browser_session(session, configuration, admin_user, status=status, reason=reason).id
    client.cookies.set(OIDC_BROWSER_SESSION_COOKIE_NAME, build_cookie_value(previous_id, BROWSER_SECRET))
    state = _authorization_query(client)["state"][0]
    location = _finish_idp_sign_in(client, monkeypatch, admin_user, state=state, authenticated_at=datetime.now(timezone.utc))

    response = client.post("/api/auth/oidc/exchange", json={"grant": location.partition("#grant=")[2]})

    assert response.status_code == 200
    session.expire_all()
    previous_session = session.get(OidcBrowserSession, previous_id)
    assert previous_session is not None
    assert previous_session.status == OidcBrowserSessionStatus.REVOKED
    assert previous_session.revocation_reason == expected_reason
    audit_events = session.exec(select(AuditEvent).where(col(AuditEvent.event_name) == AuditEventName.BROWSER_SESSION_REVOKED)).all()
    assert len(audit_events) == expected_audit_events
