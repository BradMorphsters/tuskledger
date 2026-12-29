"""Shared FastAPI dependencies."""
from __future__ import annotations

from fastapi import HTTPException, Request, status

from app.config import settings
from app.database import _is_demo_request
from app.request_trust import bypass_applies, is_trusted_client


def require_auth(request: Request) -> int:
    """Require an authenticated session with MFA verified.

    Returns the authenticated user's ID. Raises 401 otherwise. Use as a
    FastAPI dependency on routers that must be gated behind login+MFA.

    Three short-circuits ahead of the real check:
      1. DEV_BYPASS_AUTH=true and the request comes from the laptop itself.
      2. The request is in demo mode — synthetic data, no auth needed. The
         cookie is client-supplied and some routes also touch non-database
         state, so off the public demo this too is laptop-only.
      3. Otherwise, normal session+MFA gating applies.
    """
    if bypass_applies(request):
        return 0
    if _is_demo_request(request) and (
        settings.DEMO_LOCKED or is_trusted_client(request)
    ):
        return 0
    return _require_session(request)


def require_real_auth(request: Request) -> int:
    """Like require_auth, but a demo cookie never stands in for a login.

    For routes whose state isn't in the database, so the demo cookie doesn't
    redirect them to synthetic data. Agent trading is the one that matters:
    its proposals and Robinhood connection are the real ones in either mode.
    So on the owner's own install a demo request is refused outright, even
    when login is off: the demo gets shown to other people, and Approve there
    would place a real order. The public demo has no real ones to protect.
    """
    if settings.DEMO_LOCKED:
        return 0
    user_id = 0 if bypass_applies(request) else _require_session(request)
    if _is_demo_request(request):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Agent Trading works on your real account, so it is off in demo mode.",
        )
    return user_id


def _require_session(request: Request) -> int:
    user_id = request.session.get("user_id")
    mfa_ok = request.session.get("mfa_verified")
    if not user_id or not mfa_ok:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Authentication required.",
        )

    # Guard against sessions that were issued before TOTP setup completed.
    # If a user somehow holds a session cookie from a previous partial setup
    # (e.g. setup/start was called again before verify), their totp_verified
    # flag will be False — treat them as unauthenticated so they go through
    # the full login + TOTP flow rather than silently bypassing MFA.
    from app.database import get_real_db
    db = next(get_real_db())
    try:
        from app.models import User
        user = db.query(User).filter(User.id == user_id).first()
        if user is not None and not user.totp_verified:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Authentication required.",
            )
    finally:
        db.close()

    return user_id
