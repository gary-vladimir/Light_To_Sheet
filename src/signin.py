"""
Who is asking: sign-in with Google, through Firebase.

Slow to load, so ``app`` only does so when it needs to (see ``later``). Loading
it sets Firebase up with the account the service runs under, which the library
in ``storage`` uses as well.
"""

from __future__ import annotations

import base64
import json
import logging
import os

import firebase_admin
import google.auth.compute_engine       # noqa: F401 (else the first question to Google would import it)
from firebase_admin import auth

from .errors import AuthError

log = logging.getLogger(__name__)

# Google's keys are there in a moment or not at all. (It would wait for two minutes.)
# Given options, the library doesn't look into FIREBASE_CONFIG any more, so whoever uses that says it there.
firebase_admin.initialize_app(options=None if os.environ.get("FIREBASE_CONFIG") else {"httpTimeout": 10})


def check(token: str) -> dict:
    """What Google says about the person who sent ``token``.

    Raises ``AuthError`` if it is not a valid sign-in (any more). Any other
    error says nothing about that: then it could not be checked.
    """
    try:
        # Google's clock may be a little ahead of ours. Whoever has just signed in would come from the future.
        return auth.verify_id_token(token, clock_skew_seconds=10)
    except auth.InvalidIdTokenError as e:           # which includes expired and revoked ones
        log.warning("A sign-in was refused: %s", type(e).__name__)
        raise AuthError("Your sign-in has expired. Please sign in again.") from e


def fetch_keys() -> None:
    """Get the keys that sign-ins are checked with, so that the first check need not wait for them.

    Firebase fetches them, and keeps them for some hours, when it has a token
    to check. So it is given one that looks right but that nobody signed.
    """
    project = firebase_admin.get_app().project_id
    header = {"alg": "RS256", "kid": "nobody"}
    claims = {"iss": f"https://securetoken.google.com/{project}", "aud": project, "sub": "nobody"}
    parts = [base64.urlsafe_b64encode(json.dumps(part).encode()).decode().rstrip("=") for part in (header, claims)]
    try:
        auth.verify_id_token(".".join([*parts, "unsigned"]))
    except auth.InvalidIdTokenError:
        pass
