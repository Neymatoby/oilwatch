"""
scheduler.py — Periodic job scheduler for the Oil Rig Thermal Monitor.

Runs the full pipeline (download → analyse → report) on a configurable
interval using the ``schedule`` library.  Designed to run as a long-lived
process with robust error handling so that one failed iteration does not
kill the loop.
"""

from __future__ import annotations

import logging
import time
import traceback
import json
import os
from pathlib import Path
from datetime import datetime, timezone
from typing import Optional

import schedule as sched_lib

import config
from analysis.report import generate_report
from analysis.thermal_analysis import analyze_site
from downloader import download_latest

logger = logging.getLogger(__name__)
_LOCK_FILE = config.LOG_DIR / "daily_pipeline.lock"
_HEALTH_FILE = config.REPORT_DIR / "scheduler_health.json"


# ---------------------------------------------------------------------------
# The scheduled job
# ---------------------------------------------------------------------------

def run_scheduled_job() -> None:
    """Release run locks on all error paths, including report/health failures."""
    try:
        _run_scheduled_job_impl()
    finally:
        # Only the process that acquired the lock may remove it.
        if globals().get("_owned_run_lock"):
            _LOCK_FILE.unlink(missing_ok=True)
            globals()["_owned_run_lock"] = False


def _run_scheduled_job_impl() -> None:
    """Execute a single pipeline iteration: download → analyse → report.

    This function is safe to call directly for a one-shot run or to
    be registered with the ``schedule`` library for recurring execution.
    """
    global _owned_run_lock
    _owned_run_lock = False
    _LOCK_FILE.parent.mkdir(parents=True, exist_ok=True)
    _HEALTH_FILE.parent.mkdir(parents=True, exist_ok=True)
    run_id = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    if _LOCK_FILE.exists() and time.time() - _LOCK_FILE.stat().st_mtime > 12 * 3600:
        logger.warning("Removing stale acquisition lock older than 12 hours.")
        _LOCK_FILE.unlink(missing_ok=True)
    try:
        lock_fd = os.open(_LOCK_FILE, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
        os.write(lock_fd, run_id.encode("ascii"))
        os.close(lock_fd)
        _owned_run_lock = True
    except FileExistsError:
        logger.warning("A daily acquisition is already running; skipping %s.", run_id)
        return

    logger.info("========  Scheduled run %s  ========", run_id)
    health = {"run_id": run_id, "started_at": datetime.now(timezone.utc).isoformat(), "status": "running"}
    _HEALTH_FILE.write_text(json.dumps(health, indent=2), encoding="utf-8")

    # ── Step 1: Download latest data ──────────────────────────────────
    try:
        logger.info("[1/3] Downloading latest satellite data …")
        download_summary = download_latest()
        logger.info(
            "[1/3] Download complete — %d site(s) processed.",
            len(download_summary),
        )
    except Exception:
        logger.error(
            "[1/3] Download step failed:\n%s", traceback.format_exc()
        )
        download_summary = {}

    # ── Step 2: Analyse all sites ─────────────────────────────────────
    today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    analysis_results = []

    try:
        logger.info("[2/3] Running thermal analysis …")
        for site_key in config.SITES:
            try:
                result = analyze_site(site_key, today)
                analysis_results.append(result)
            except Exception:
                logger.error(
                    "[2/3] Analysis failed for site '%s':\n%s",
                    site_key, traceback.format_exc(),
                )
        logger.info(
            "[2/3] Analysis complete — %d site(s) analysed.",
            len(analysis_results),
        )
    except Exception:
        logger.error(
            "[2/3] Analysis step failed:\n%s", traceback.format_exc()
        )

    # ── Step 3: Generate report ───────────────────────────────────────
    report_ok = False
    try:
        logger.info("[3/3] Generating report …")
        report_path = generate_report(analysis_results, date=today)
        report_ok = True
        logger.info("[3/3] Report saved → %s", report_path)
    except Exception:
        logger.error(
            "[3/3] Report generation failed:\n%s", traceback.format_exc()
        )

    successful = sum(
        1 for site in download_summary.values()
        for dataset in site.get("datasets", {}).values()
        if dataset.get("status") == "success"
    )
    errors = sum(
        1 for site in download_summary.values()
        for dataset in site.get("datasets", {}).values()
        if dataset.get("status") == "error"
    )
    health.update({
        "finished_at": datetime.now(timezone.utc).isoformat(),
        "status": "success" if successful and not errors and report_ok else ("partial" if successful else "failed"),
        "report_generated": report_ok,
        "successful_datasets": successful,
        "dataset_errors": errors,
    })
    _HEALTH_FILE.write_text(json.dumps(health, indent=2), encoding="utf-8")
    _LOCK_FILE.unlink(missing_ok=True)
    logger.info("========  Run %s finished (%s) ========", run_id, health["status"])


# ---------------------------------------------------------------------------
# Scheduler loop
# ---------------------------------------------------------------------------

def start_scheduler(
    interval_hours: Optional[int] = None,
) -> None:
    """Start the recurring scheduler loop.

    Parameters
    ----------
    interval_hours : int or None
        Hours between pipeline runs.  Defaults to
        ``config.SCHEDULE_INTERVAL_HOURS``.

    Notes
    -----
    This function blocks indefinitely.  Stop it with ``Ctrl+C``.
    """
    hours = interval_hours

    # Register the job
    if hours:
        logger.info("Starting scheduler — every %d hour(s).", hours)
        sched_lib.every(hours).hours.do(run_scheduled_job)
    else:
        logger.info("Starting scheduler — daily at %s UTC.", config.SCHEDULE_DAILY_AT)
        sched_lib.every().day.at(config.SCHEDULE_DAILY_AT, "UTC").do(run_scheduled_job)

    # Run once immediately on start
    logger.info("Executing initial run now …")
    run_scheduled_job()

    # Enter the blocking loop
    try:
        while True:
            sched_lib.run_pending()
            time.sleep(60)  # check every minute
    except KeyboardInterrupt:
        logger.info("Scheduler stopped by user (Ctrl+C).")
    except Exception:
        logger.critical(
            "Scheduler loop crashed:\n%s", traceback.format_exc()
        )
        raise
