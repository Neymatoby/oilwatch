#!/usr/bin/env python3
"""
run.py — CLI entry point for the Oil Rig Thermal Monitoring System.

Usage examples
--------------
    python run.py auth
    python run.py download --sites all --days 30
    python run.py download --sites bonny_island,forcados --days 7
    python run.py analyze  --date 2026-06-05
    python run.py report   --date 2026-06-05
    python run.py schedule
    python run.py dashboard
"""

from __future__ import annotations

import argparse
import json
import logging
import sys
from datetime import datetime, timezone
from pathlib import Path

_PROJECT_ROOT = Path(__file__).resolve().parent
_RUNTIME_PACKAGES = _PROJECT_ROOT / ".runtime_packages"
if _RUNTIME_PACKAGES.exists():
    sys.path.insert(0, str(_RUNTIME_PACKAGES))

# Windows background tasks often inherit a legacy cp1252 console. Keep CLI
# status output from crashing when redirected to scheduler logs.
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

# ---------------------------------------------------------------------------
# Logging setup (runs before any project import so all loggers inherit)
# ---------------------------------------------------------------------------

def _setup_logging() -> None:
    """Configure root logger to write to both console and a log file."""
    # Lazy import config here so that logging is configured first
    import config as cfg

    log_file = cfg.LOG_DIR / "oil_rig_monitor.log"
    cfg.LOG_DIR.mkdir(parents=True, exist_ok=True)

    fmt = "%(asctime)s  %(levelname)-8s  %(name)s  %(message)s"
    handlers = [
        logging.StreamHandler(sys.stdout),
        logging.FileHandler(log_file, encoding="utf-8"),
    ]

    logging.basicConfig(
        level=logging.INFO,
        format=fmt,
        handlers=handlers,
    )


# ---------------------------------------------------------------------------
# Sub-command handlers
# ---------------------------------------------------------------------------

def _cmd_auth(args: argparse.Namespace) -> None:
    """Authenticate with Google Earth Engine."""
    from auth import authenticate_gee

    print("🔐  Authenticating with Google Earth Engine …")
    ok = authenticate_gee(force=args.force)
    if ok:
        print("✅  Authentication successful.")
    else:
        print("❌  Authentication failed. See log for details.")
        sys.exit(1)


def _cmd_download(args: argparse.Namespace) -> None:
    """Download satellite data for sites."""
    from auth import authenticate_gee
    from downloader import download_all_sites

    print("🔐  Initialising GEE …")
    if not authenticate_gee():
        print("❌  GEE authentication failed.")
        sys.exit(1)

    sites = None if args.sites == "all" else args.sites.split(",")
    days = args.days

    print(f"📡  Downloading data for {'all sites' if sites is None else sites}  "
          f"(last {days} days) …")
    summary = download_all_sites(sites=sites, days=days)

    # Print summary table
    print("\n" + "=" * 60)
    print(f"{'Site':<30} {'Dataset':<18} {'Status'}")
    print("-" * 60)
    for site_key, site_data in summary.items():
        for ds_name, ds_result in site_data.get("datasets", {}).items():
            status = ds_result.get("status", "unknown")
            icon = "✅" if status == "success" else ("⚠️" if status == "skipped" else "❌")
            print(f"{site_key:<30} {ds_name:<18} {icon} {status}")
    print("=" * 60)
    print("Download complete.")


def _cmd_analyze(args: argparse.Namespace) -> None:
    """Run thermal analysis for a date."""
    import config as cfg
    from analysis.thermal_analysis import analyze_site

    date = args.date or datetime.now(timezone.utc).strftime("%Y-%m-%d")
    sites = None if args.sites == "all" else args.sites.split(",")
    site_keys = sites if sites else list(cfg.SITES.keys())

    print(f"🔬  Analysing {len(site_keys)} site(s) for {date} …")
    results = []
    for key in site_keys:
        result = analyze_site(key, date)
        results.append(result)
        status = result.get("status", "unknown")
        icon = {"normal": "🟢", "warning": "🟡", "critical": "🔴"}.get(status, "⚪")
        print(f"  {icon}  {result.get('name', key)}: {status}")

    print(f"\nAnalysis complete — {len(results)} site(s) processed.")

    # Store results in a temp file for the report command
    tmp_path = cfg.REPORT_DIR / f".analysis_{date}.json"
    tmp_path.write_text(json.dumps(results, indent=2, default=str), encoding="utf-8")


def _cmd_report(args: argparse.Namespace) -> None:
    """Generate report for a date."""
    import config as cfg
    from analysis.report import generate_report, generate_summary_report
    from analysis.thermal_analysis import analyze_site

    date = args.date or datetime.now(timezone.utc).strftime("%Y-%m-%d")

    # Try loading cached analysis results
    tmp_path = cfg.REPORT_DIR / f".analysis_{date}.json"
    if tmp_path.exists():
        print(f"📄  Loading cached analysis results from {tmp_path.name} …")
        results = json.loads(tmp_path.read_text(encoding="utf-8"))
    else:
        print(f"🔬  No cached analysis — running analysis for {date} …")
        results = []
        for key in cfg.SITES:
            results.append(analyze_site(key, date))

    print(f"📝  Generating report for {date} …")
    report_path = generate_report(results, date=date)
    print(f"✅  Report written → {report_path}")

    if args.summary:
        print("📊  Generating summary report …")
        summary = generate_summary_report()
        print(f"✅  Summary written — {summary.get('reports_count', 0)} report(s) aggregated.")


def _cmd_schedule(args: argparse.Namespace) -> None:
    """Start the recurring scheduler."""
    from auth import authenticate_gee
    from scheduler import start_scheduler

    print("🔐  Initialising GEE …")
    if not authenticate_gee():
        print("❌  GEE authentication failed.")
        sys.exit(1)

    hours = args.interval or None
    print(f"⏰  Starting scheduler (every {hours or 'default'} hours) …")
    print("    Press Ctrl+C to stop.\n")
    start_scheduler(interval_hours=hours)


def _cmd_daily(args: argparse.Namespace) -> None:
    """Run one authenticated daily acquisition/analysis/report cycle."""
    from auth import authenticate_gee
    from scheduler import run_scheduled_job

    if not authenticate_gee():
        print("Earth Engine authentication failed.")
        sys.exit(1)
    run_scheduled_job()


def _cmd_dashboard(args: argparse.Namespace) -> None:
    """Launch the full dashboard and initialize Earth Engine automatically."""
    from dashboard import server as dashboard_server

    port = args.port
    print(f"🌐  Starting OilWatch dashboard on http://localhost:{port}")
    print("    Checking Google Earth Engine credentials...")
    gee_ok = dashboard_server._try_gee_init()
    if gee_ok:
        print("    ✅ Earth Engine connected; live Sentinel-2 tiles are ready.")
    else:
        print("    ⚠️ Earth Engine is not ready yet; the server will retry automatically.")
    dashboard_server._start_gee_keepalive()
    print("    Press Ctrl+C to stop.\n")

    with dashboard_server.http.server.ThreadingHTTPServer(
        ("127.0.0.1", port), dashboard_server.DashboardHandler
    ) as httpd:
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            dashboard_server._gee_keepalive_stop.set()
            print("\nDashboard stopped.")


def _cmd_leak_detect(args: argparse.Namespace) -> None:
    """Run Sentinel-2 multi-spectral pipeline leak detection and 10m buffer generation."""
    from datetime import timedelta
    from auth import authenticate_gee
    from analysis.leak_analysis import analyze_all_sites_leaks

    print("🔐  Initialising GEE …")
    if not authenticate_gee():
        print("❌  GEE authentication failed.")
        sys.exit(1)

    sites = None if args.sites == "all" else [s.strip() for s in args.sites.split(",")]
    days = args.days
    end_date = args.date or datetime.now(timezone.utc).strftime("%Y-%m-%d")
    start_date = (datetime.strptime(end_date, "%Y-%m-%d") - timedelta(days=days)).strftime("%Y-%m-%d")

    print(f"🛰️  Running Sentinel-2 leak detection for {'all sites' if sites is None else sites} ({start_date} → {end_date}) …")
    print(f"    Buffer radius: {args.buffer}m search circles\n")

    results = analyze_all_sites_leaks(sites=sites, start_date=start_date, end_date=end_date)

    print("\n" + "=" * 72)
    print(f"{'Site':<30} {'Total':<8} {'Flares':<8} {'Discoloration':<16} {'Veg Stress'}")
    print("-" * 72)
    for res in results:
        name = res.get("name", res.get("site", "unknown"))
        summary = res.get("leak_summary", {})
        total = summary.get("total_alerts", 0)
        flares = summary.get("flares", 0)
        spills = summary.get("water_discoloration", 0)
        veg = summary.get("vegetation_stress", 0)
        icon = "🔴" if flares > 0 else ("🟡" if total > 0 else "🟢")
        print(f"{icon} {name:<28} {total:<8} {flares:<8} {spills:<16} {veg}")
    print("=" * 72)
    print("✅  GeoJSON 10m search buffer polygons saved under data/downloads/<site>/sentinel_leak/\n")


# ---------------------------------------------------------------------------
# Argument parser
# ---------------------------------------------------------------------------

def build_parser() -> argparse.ArgumentParser:
    """Build and return the CLI argument parser."""
    parser = argparse.ArgumentParser(
        prog="oil-rig-monitor",
        description="Oil Rig Thermal Monitoring System — CLI",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    # auth
    p_auth = sub.add_parser("auth", help="Authenticate with Google Earth Engine")
    p_auth.add_argument(
        "--force", action="store_true",
        help="Force re-authentication even if credentials exist",
    )

    # download
    p_dl = sub.add_parser("download", help="Download satellite data")
    p_dl.add_argument(
        "--sites", default="all",
        help="Comma-separated site keys, or 'all' (default: all)",
    )
    p_dl.add_argument(
        "--days", type=int, default=30,
        help="Number of look-back days (default: 30)",
    )

    # analyze
    p_an = sub.add_parser("analyze", help="Run thermal analysis")
    p_an.add_argument(
        "--date", default=None,
        help="ISO date to analyse (default: today UTC)",
    )
    p_an.add_argument(
        "--sites", default="all",
        help="Comma-separated site keys, or 'all' (default: all)",
    )

    # report
    p_rp = sub.add_parser("report", help="Generate report")
    p_rp.add_argument(
        "--date", default=None,
        help="ISO date for the report (default: today UTC)",
    )
    p_rp.add_argument(
        "--summary", action="store_true",
        help="Also generate an aggregated summary report",
    )

    # schedule
    p_sc = sub.add_parser("schedule", help="Start the 24h scheduler")
    p_sc.add_argument(
        "--interval", type=int, default=None,
        help="Override interval in hours (default: from .env)",
    )

    sub.add_parser("daily", help="Run one daily acquisition/analysis/report cycle")

    # dashboard
    p_db = sub.add_parser("dashboard", help="Launch dashboard HTTP server")
    p_db.add_argument(
        "--port", type=int, default=8080,
        help="Port to serve on (default: 8080)",
    )

    # leak-detect
    p_lk = sub.add_parser(
        "leak-detect",
        help="Run Sentinel-2 multi-spectral pipeline leak detection with 10m search buffers",
    )
    p_lk.add_argument(
        "--sites", default="all",
        help="Comma-separated site keys, or 'all' (default: all)",
    )
    p_lk.add_argument(
        "--days", type=int, default=30,
        help="Lookback days for clean imagery (default: 30)",
    )
    p_lk.add_argument(
        "--date", default=None,
        help="ISO end date (default: today UTC)",
    )
    p_lk.add_argument(
        "--buffer", type=float, default=10.0,
        help="Search buffer radius in meters for drone dispatch (default: 10.0)",
    )

    return parser


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

def main() -> None:
    """Parse arguments and dispatch to the appropriate sub-command."""
    _setup_logging()
    parser = build_parser()
    args = parser.parse_args()

    dispatch = {
        "auth": _cmd_auth,
        "download": _cmd_download,
        "analyze": _cmd_analyze,
        "report": _cmd_report,
        "schedule": _cmd_schedule,
        "daily": _cmd_daily,
        "dashboard": _cmd_dashboard,
        "leak-detect": _cmd_leak_detect,
    }

    handler = dispatch.get(args.command)
    if handler:
        handler(args)
    else:
        parser.print_help()
        sys.exit(1)


if __name__ == "__main__":
    main()
