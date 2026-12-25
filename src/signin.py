"""
Who is asking: sign-in with Google, through Firebase.

Slow to load, so ``app`` only does so when it needs to (see ``later``). Loading
it sets Firebase up with the account the service runs under, which the library
in ``storage`` uses as well.
"""

from __future__ import annotations

import base64
import json

import firebase_admin
import google.auth.compute_engine       # noqa: F401 (else the first question to Google would import it)
from firebase_admin import auth

firebase_admin.initialize_app()


def check(token: str) -> dict:
    """What Google says about the person who sent ``token``. Raises if it is not valid (any more)."""
    return auth.verify_id_token(token)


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
