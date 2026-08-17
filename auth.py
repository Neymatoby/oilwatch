"""
auth.py — Google Earth Engine authentication and initialisation.

Provides a single entry point, ``authenticate_gee()``, that checks for
existing credentials, runs ``ee.Authenticate()`` if needed, and then
initialises the EE Python client for the configured cloud project.
"""

from __future__ import annotations

import logging
import json
import os
from pathlib import Path

import ee

import config

logger = logging.getLogger(__name__)


def _credentials_exist() -> bool:
    """Return *True* if a persisted GEE credential file is present."""
    # ee stores credentials under ~/.config/earthengine/credentials
    cred_path = Path.home() / ".config" / "earthengine" / "credentials"
    if cred_path.exists():
        logger.debug("Found existing GEE credentials at %s", cred_path)
        return True

    # Windows alternative path
    appdata = Path.home() / "AppData" / "Roaming" / "earthengine" / "credentials"
    if appdata.exists():
        logger.debug("Found existing GEE credentials at %s", appdata)
        return True

    return False


def authenticate_gee(force: bool = False) -> bool:
    """Authenticate with Google Earth Engine and initialise the client.

    Parameters
    ----------
    force : bool, optional
        If *True*, re-run ``ee.Authenticate()`` even when credentials
        already exist on disk.  Defaults to *False*.

    Returns
    -------
    bool
        *True* on successful initialisation, *False* otherwise.

    Raises
    ------
    RuntimeError
        If initialisation fails after authentication.
    """
    project_id = config.GEE_PROJECT_ID
    service_key = os.getenv("GOOGLE_APPLICATION_CREDENTIALS")
    credentials = None
    logger.info("GEE target project: %s", project_id)

    # ------------------------------------------------------------------
    # Step 1 — Authenticate (interactive browser flow if needed)
    # ------------------------------------------------------------------
    try:
        if service_key:
            key_path = Path(service_key).expanduser().resolve()
            if not key_path.is_file():
                logger.error("Service-account credential file was not found: %s", key_path)
                return False
            key_metadata = json.loads(key_path.read_text(encoding="utf-8"))
            service_email = key_metadata.get("client_email")
            if not service_email:
                logger.error("Service-account credential has no client_email field.")
                return False
            credentials = ee.ServiceAccountCredentials(service_email, str(key_path))
            logger.info("Using service-account credentials for %s.", service_email)
        elif force or not _credentials_exist():
            logger.info(
                "No cached credentials found (or --force).  "
                "Launching interactive authentication flow …"
            )
            ee.Authenticate()
            logger.info("Authentication succeeded.")
        else:
            logger.info("Using cached GEE credentials.")
    except Exception as exc:
        logger.error(
            "GEE authentication failed: %s.  "
            "Try running  ee.Authenticate()  interactively in a notebook, "
            "or set the GOOGLE_APPLICATION_CREDENTIALS environment variable "
            "to point to a service-account key file.",
            exc,
        )
        return False

    # ------------------------------------------------------------------
    # Step 2 — Initialise the Earth Engine client
    # ------------------------------------------------------------------
    try:
        ee.Initialize(credentials=credentials, project=project_id)
        logger.info(
            "Earth Engine initialised successfully (project=%s).", project_id
        )
        return True
    except ee.EEException as exc:
        logger.error(
            "ee.Initialize() failed for project '%s': %s.  "
            "Make sure the Earth Engine API is enabled for this project and "
            "that your account has access.",
            project_id,
            exc,
        )
        return False
    except Exception as exc:
        logger.error("Unexpected error during ee.Initialize(): %s", exc)
        return False
