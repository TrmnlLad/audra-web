"""PIN-based auth endpoints.

Flow:
  1. POST /api/auth/lookup  {username}        -> {exists, has_pin, ...}
  2a. (has_pin == false)  POST /api/auth/set-pin  {username, pin}  -> ProfileRead
  2b. (has_pin == true)   POST /api/auth/login    {username, pin}  -> ProfileRead

Legacy profiles (created before auth) have no PIN; they set one on first login.
This is a lightweight scheme suited to a small, trusted group of profiles — the
backend verifies the PIN and the client persists the active profile id.
"""
from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from ..database import get_db
from ..models import Profile
from ..profile_response import profile_to_read
from ..schemas import AuthLookup, AuthLookupResponse, PinPayload, ProfileRead
from ..security import hash_pin, verify_pin

router = APIRouter(prefix="/api/auth", tags=["auth"])


def _get_by_username(db: Session, username: str) -> Profile | None:
    """Case-insensitive username lookup (friendlier on mobile keyboards)."""
    return db.scalar(
        select(Profile).where(func.lower(Profile.username) == username.lower())
    )


@router.post("/lookup", response_model=AuthLookupResponse)
async def lookup(payload: AuthLookup, db: Session = Depends(get_db)) -> AuthLookupResponse:
    profile = _get_by_username(db, payload.username)
    if profile is None:
        return AuthLookupResponse(exists=False, has_pin=False)
    return AuthLookupResponse(
        exists=True,
        has_pin=profile.pin_hash is not None,
        display_name=profile.display_name,
        accent_color=profile.accent_color,
    )


@router.post("/set-pin", response_model=ProfileRead)
async def set_pin(payload: PinPayload, db: Session = Depends(get_db)) -> ProfileRead:
    """First-time PIN setup for a profile that has none yet."""
    profile = _get_by_username(db, payload.username)
    if profile is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="No account with that username.",
        )
    if profile.pin_hash is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="A PIN is already set for this account. Please log in.",
        )
    profile.pin_hash = hash_pin(payload.pin)
    db.commit()
    db.refresh(profile)
    return profile_to_read(db, profile)


@router.post("/login", response_model=ProfileRead)
async def login(payload: PinPayload, db: Session = Depends(get_db)) -> ProfileRead:
    profile = _get_by_username(db, payload.username)
    if profile is None or not verify_pin(payload.pin, profile.pin_hash):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Incorrect username or PIN.",
        )
    return profile_to_read(db, profile)
