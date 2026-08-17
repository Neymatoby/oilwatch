"""
exporter.py — Image and table export utilities for Google Earth Engine.

Supports two export paths:

1. **Drive export** — asynchronous batch tasks written to Google Drive.
2. **Direct download** — synchronous download via ``ee.Image.getDownloadUrl``
   saved to a local file (best for small regions / low resolution).
"""

from __future__ import annotations

import logging
import time
from pathlib import Path
from typing import Optional

import ee
import requests

import config

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# Drive exports
# ---------------------------------------------------------------------------

def export_image_to_drive(
    image: ee.Image,
    description: str,
    roi: ee.Geometry,
    scale: int = config.DEFAULT_SCALE,
    folder: str = "OilRigMonitor",
    crs: str = config.DEFAULT_CRS,
) -> ee.batch.Task:
    """Start a Drive export task for *image* and return the task handle.

    Parameters
    ----------
    image : ee.Image
        Image to export.
    description : str
        Human-readable task description (also used as filename root).
    roi : ee.Geometry
        Region to export.
    scale : int
        Pixel size in metres.
    folder : str
        Google Drive folder name.
    crs : str
        Coordinate reference system string.

    Returns
    -------
    ee.batch.Task
        The started export task.
    """
    logger.info(
        "Starting Drive export  '%s'  (scale=%d, crs=%s, folder=%s)",
        description, scale, crs, folder,
    )

    task = ee.batch.Export.image.toDrive(
        image=image,
        description=description,
        folder=folder,
        region=roi,
        scale=scale,
        crs=crs,
        maxPixels=1e13,
        fileFormat="GeoTIFF",
    )
    task.start()
    logger.info("Task '%s' started  (id=%s).", description, task.id)
    return task


def export_table_to_drive(
    feature_collection: ee.FeatureCollection,
    description: str,
    folder: str = "OilRigMonitor",
    file_format: str = "CSV",
) -> ee.batch.Task:
    """Start a Drive export task for a FeatureCollection.

    Parameters
    ----------
    feature_collection : ee.FeatureCollection
        Collection to export.
    description : str
        Task description / filename root.
    folder : str
        Google Drive folder name.
    file_format : str
        ``"CSV"``, ``"GeoJSON"``, ``"KML"``, or ``"SHP"``.

    Returns
    -------
    ee.batch.Task
    """
    logger.info(
        "Starting table export  '%s'  (format=%s, folder=%s)",
        description, file_format, folder,
    )

    task = ee.batch.Export.table.toDrive(
        collection=feature_collection,
        description=description,
        folder=folder,
        fileFormat=file_format,
    )
    task.start()
    logger.info("Task '%s' started  (id=%s).", description, task.id)
    return task


# ---------------------------------------------------------------------------
# Direct download
# ---------------------------------------------------------------------------

def export_image_direct(
    image: ee.Image,
    roi: ee.Geometry,
    filename: str | Path,
    scale: int = config.DEFAULT_SCALE,
    crs: str = config.DEFAULT_CRS,
) -> Path:
    """Download an image directly to a local GeoTIFF file.

    Uses ``ee.Image.getDownloadUrl`` which is best suited for small
    regions at moderate resolution.  For large exports prefer
    :func:`export_image_to_drive`.

    Parameters
    ----------
    image : ee.Image
        Image to download.
    roi : ee.Geometry
        Region to download.
    filename : str or Path
        Destination file path.
    scale : int
        Pixel size in metres.
    crs : str
        Coordinate reference system string.

    Returns
    -------
    Path
        The resolved path to the saved file.

    Raises
    ------
    RuntimeError
        If the download request fails.
    """
    filepath = Path(filename)
    filepath.parent.mkdir(parents=True, exist_ok=True)

    logger.info(
        "Direct-downloading image to %s  (scale=%d, crs=%s)",
        filepath, scale, crs,
    )

    try:
        url = image.getDownloadUrl({
            "region": roi,
            "scale": scale,
            "crs": crs,
            "format": "GEO_TIFF",
        })
    except ee.EEException as exc:
        msg = f"getDownloadUrl failed: {exc}"
        logger.error(msg)
        raise RuntimeError(msg) from exc

    response = requests.get(url, timeout=300, stream=True)
    if response.status_code != 200:
        msg = (
            f"Image download returned HTTP {response.status_code}: "
            f"{response.text[:500]}"
        )
        logger.error(msg)
        raise RuntimeError(msg)

    with open(filepath, "wb") as fh:
        for chunk in response.iter_content(chunk_size=8192):
            fh.write(chunk)

    logger.info("Saved %s  (%d bytes).", filepath, filepath.stat().st_size)
    return filepath


# ---------------------------------------------------------------------------
# Task management
# ---------------------------------------------------------------------------

def check_task_status(task: ee.batch.Task) -> dict:
    """Return the current status dict of an EE batch task.

    Returns
    -------
    dict
        Keys include ``state``, ``description``, ``id``, etc.
    """
    status = task.status()
    logger.debug("Task %s status: %s", task.id, status.get("state"))
    return status


def wait_for_task(
    task: ee.batch.Task,
    timeout: int = 600,
    poll_interval: int = 10,
) -> dict:
    """Block until *task* completes or *timeout* seconds elapse.

    Parameters
    ----------
    task : ee.batch.Task
        A started EE batch task.
    timeout : int
        Maximum seconds to wait.
    poll_interval : int
        Seconds between status polls.

    Returns
    -------
    dict
        Final task status.

    Raises
    ------
    TimeoutError
        If the task does not complete within *timeout* seconds.
    RuntimeError
        If the task ends with an error state.
    """
    logger.info(
        "Waiting for task %s  (timeout=%ds, poll=%ds) …",
        task.id, timeout, poll_interval,
    )

    elapsed = 0
    while elapsed < timeout:
        status = task.status()
        state = status.get("state", "UNKNOWN")

        if state == "COMPLETED":
            logger.info("Task %s completed successfully.", task.id)
            return status

        if state in ("FAILED", "CANCELLED", "CANCEL_REQUESTED"):
            error_msg = status.get("error_message", "unknown error")
            msg = f"Task {task.id} ended with state {state}: {error_msg}"
            logger.error(msg)
            raise RuntimeError(msg)

        logger.debug(
            "Task %s state=%s  (%ds elapsed)", task.id, state, elapsed
        )
        time.sleep(poll_interval)
        elapsed += poll_interval

    msg = f"Task {task.id} timed out after {timeout}s (last state: {state})"
    logger.error(msg)
    raise TimeoutError(msg)
