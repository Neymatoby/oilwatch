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


_tunnel_proc = None


def _stop_public_tunnel() -> None:
    """Terminate any running public SSH tunnel subprocess."""
    global _tunnel_proc
    if _tunnel_proc is not None:
        try:
            _tunnel_proc.terminate()
            _tunnel_proc.wait(timeout=2)
        except Exception:
            try:
                _tunnel_proc.kill()
            except Exception:
                pass
        _tunnel_proc = None


def _start_public_tunnel(port: int, wait_for_url: bool = False) -> str | None:
    """Spawn an SSH tunnel to localhost.run for temporary public access.

    Uses 127.0.0.1 directly to prevent IPv6 localhost resolution failures on Windows.
    Runs entirely in a background daemon thread so the main server is not blocked.
    The public URL is logged, printed, and saved to tmp/public_url.txt.
    """
    global _tunnel_proc
    import subprocess
    import threading
    import re
    import time
    import atexit

    tmp_dir = _PROJECT_ROOT / "tmp"
    tmp_dir.mkdir(parents=True, exist_ok=True)
    tunnel_out = tmp_dir / "tunnel_output.log"
    tunnel_url_file = tmp_dir / "public_url.txt"
    pid_file = tmp_dir / "tunnel.pid"

    # Check if an existing tunnel process is already healthy and running
    if _tunnel_proc is not None and _tunnel_proc.poll() is None:
        if tunnel_url_file.exists():
            current_url = tunnel_url_file.read_text(encoding="utf-8").strip()
            if current_url:
                print(f"  ℹ️  Public tunnel already active: {current_url}", flush=True)
                return current_url

    # Check if a detached tunnel from pid_file is still running
    if pid_file.exists():
        try:
            saved_pid = int(pid_file.read_text(encoding="utf-8").strip())
            # Check if this PID is an active ssh process
            import ctypes
            kernel32 = ctypes.windll.kernel32
            SYNCHRONIZE = 0x00100000
            h = kernel32.OpenProcess(SYNCHRONIZE, False, saved_pid)
            if h:
                kernel32.CloseHandle(h)
                if tunnel_url_file.exists():
                    current_url = tunnel_url_file.read_text(encoding="utf-8").strip()
                    if current_url:
                        print()
                        print("  ┌────────────────────────────────────────────────────────┐")
                        print("  │            🌐  PUBLIC ACCESS LINK ACTIVE               │")
                        print(f"  │  {current_url : <54}│")
                        print("  │                                                        │")
                        print("  │  Active HTTPS address for external viewers.            │")
                        print("  └────────────────────────────────────────────────────────┘")
                        print(flush=True)
                        return current_url
        except Exception:
            pass

    # Clear previous run's files
    for f in (tunnel_out, tunnel_url_file, pid_file):
        try:
            if f.exists():
                f.unlink()
        except Exception:
            pass

    found_url = [None]
    url_event = threading.Event()

    def _tunnel_worker() -> None:
        global _tunnel_proc
        fout = None
        try:
            fout = open(tunnel_out, "w", encoding="utf-8", errors="replace")
            _tunnel_proc = subprocess.Popen(
                [
                    "ssh",
                    "-o", "StrictHostKeyChecking=no",
                    "-o", "ServerAliveInterval=30",
                    "-o", "ServerAliveCountMax=3",
                    "-R", f"80:127.0.0.1:{port}",
                    "nokey@localhost.run",
                ],
                stdout=fout,
                stderr=subprocess.STDOUT,
                stdin=subprocess.DEVNULL,
            )
            try:
                pid_file.write_text(str(_tunnel_proc.pid), encoding="utf-8")
            except Exception:
                pass
            atexit.register(_stop_public_tunnel)

            # Poll the output file for the public HTTPS address
            for _ in range(60):
                time.sleep(0.5)
                if not tunnel_out.exists():
                    continue
                try:
                    text = tunnel_out.read_text(encoding="utf-8", errors="replace")
                    match = re.search(r"https://[a-z0-9]+\.lhr\.life", text)
                    if match:
                        url = match.group(0)
                        found_url[0] = url
                        tunnel_url_file.write_text(url, encoding="utf-8")
                        print()
                        print("  ┌────────────────────────────────────────────────────────┐")
                        print("  │            🌐  PUBLIC ACCESS LINK ONLINE               │")
                        print(f"  │  {url : <54}│")
                        print("  │                                                        │")
                        print("  │  Temporary HTTPS address for external viewers.         │")
                        print("  │  Link expires automatically when server stops.         │")
                        print("  └────────────────────────────────────────────────────────┘")
                        print(flush=True)
                        url_event.set()
                        break
                except Exception:
                    pass
            else:
                print("  ⚠️  Public tunnel: could not obtain URL within 30 seconds.", flush=True)
                url_event.set()

            _tunnel_proc.wait()
        except FileNotFoundError:
            print("  ⚠️  Public tunnel skipped: ssh.exe not found on PATH.", flush=True)
            url_event.set()
        except Exception as exc:
            print(f"  ⚠️  Public tunnel failed: {exc}", flush=True)
            url_event.set()
        finally:
            if fout:
                try:
                    fout.close()
                except Exception:
                    pass

    thread = threading.Thread(target=_tunnel_worker, daemon=True, name="public-tunnel")
    thread.start()

    if wait_for_url:
        url_event.wait(timeout=25)
        return found_url[0]
    return None



def _is_oilwatch_server(p: int) -> bool:
    """Check if the service on port p is actually the OilWatch/NG Energy Map dashboard."""
    try:
        import urllib.request
        req = urllib.request.Request(f"http://127.0.0.1:{p}/", headers={"User-Agent": "OilWatch-Check"})
        with urllib.request.urlopen(req, timeout=1.2) as resp:
            content = resp.read().decode("utf-8", errors="ignore")
            if "NG Energy Map" in content or "OilWatch" in content or "geoworkbench" in content or "api/latest" in content:
                return True
    except Exception:
        pass
    return False


def _find_free_port(preferred: int = 8080) -> int:
    """Find a free port starting with preferred, checking if it is available or already OilWatch."""
    import socket
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.settimeout(0.3)
        if s.connect_ex(("127.0.0.1", preferred)) != 0:
            return preferred
    if _is_oilwatch_server(preferred):
        return preferred
    for candidate in [8085, 8086, 8087, 8089, 8090, 8091, 8092]:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.settimeout(0.3)
            if s.connect_ex(("127.0.0.1", candidate)) != 0:
                return candidate
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("", 0))
        return s.getsockname()[1]


def _cmd_dashboard(args: argparse.Namespace) -> None:
    """Launch the full dashboard and initialize Earth Engine automatically."""
    import socket
    port = args.port

    # Check if requested port is active
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.settimeout(0.5)
        is_port_open = (s.connect_ex(("127.0.0.1", port)) == 0)

    if is_port_open:
        if _is_oilwatch_server(port):
            print(f"⚡  OilWatch server is already running on http://localhost:{port}!")
            if not getattr(args, "no_browser", False):
                import os, webbrowser
                print(f"🌐  Opening dashboard at http://localhost:{port}")
                if os.name == 'nt':
                    os.system(f'start http://localhost:{port}')
                else:
                    webbrowser.open(f"http://localhost:{port}")
            if not getattr(args, "no_public", False):
                print("🚀  Starting public access tunnel for the running dashboard...")
                _start_public_tunnel(port, wait_for_url=False)
                print("    Press Ctrl+C to stop the tunnel.\n")
                try:
                    while True:
                        import time
                        time.sleep(1)
                except KeyboardInterrupt:
                    _stop_public_tunnel()
                    print("\nTunnel stopped.")
            return
        else:
            old_port = port
            port = _find_free_port(preferred=8085)
            print(f"⚠️  Port {old_port} is occupied by another service (e.g. Origin Weather Forecast).")
            print(f"👉  Automatically redirecting OilWatch to available port: http://localhost:{port}")

    from dashboard import server as dashboard_server

    print(f"🌐  Starting OilWatch dashboard on http://localhost:{port}")
    print("    Checking Google Earth Engine credentials...")
    gee_ok = dashboard_server._try_gee_init()
    if gee_ok:
        print("    ✅ Earth Engine connected; live Sentinel-2 tiles are ready.")
    else:
        print("    ⚠️ Earth Engine is not ready yet; the server will retry automatically.")
    dashboard_server._start_gee_keepalive()
    dashboard_server.get_monitor().start()

    # Try creating server socket
    try:
        httpd = dashboard_server.http.server.ThreadingHTTPServer(
            ("0.0.0.0", port), dashboard_server.DashboardHandler
        )
    except OSError as err:
        if getattr(err, "winerror", None) == 10048 or "Address already in use" in str(err):
            if _is_oilwatch_server(port):
                print(f"\n⚡ Port {port} is already active and serving OilWatch.")
                if not getattr(args, "no_browser", False):
                    import os
                    import webbrowser
                    print(f"🌐  Opening dashboard at http://localhost:{port}")
                    if os.name == 'nt':
                        os.system(f'start http://localhost:{port}')
                    else:
                        webbrowser.open(f"http://localhost:{port}")
                if not getattr(args, "no_public", False):
                    print("🚀  Starting public access tunnel for the running dashboard...")
                    _start_public_tunnel(port, wait_for_url=True)
                    print("    Press Ctrl+C to stop the tunnel.\n")
                    try:
                        while True:
                            import time
                            time.sleep(1)
                    except KeyboardInterrupt:
                        _stop_public_tunnel()
                        print("\nTunnel stopped.")
                return
            else:
                old_port = port
                port = _find_free_port(preferred=8085)
                print(f"⚠️  Port {old_port} was taken; switching OilWatch to port {port}.")
                httpd = dashboard_server.http.server.ThreadingHTTPServer(
                    ("0.0.0.0", port), dashboard_server.DashboardHandler
                )
        else:
            raise

    if not getattr(args, "no_browser", False):
        import os
        import time
        import threading
        import webbrowser

        def _open_browser() -> None:
            time.sleep(1.2)
            try:
                if os.name == 'nt':
                    os.system(f'start http://localhost:{port}')
                else:
                    webbrowser.open(f"http://localhost:{port}")
            except Exception:
                pass

        threading.Thread(target=_open_browser, daemon=True).start()

    print(f"🚀  OilWatch running at http://localhost:{port}")
    print("    Press Ctrl+C to stop.\n")

    # Start public SSH tunnel for remote access
    if not getattr(args, "no_public", False):
        _start_public_tunnel(port)

    with httpd:
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            _stop_public_tunnel()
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
    p_db.add_argument(
        "--no-browser", action="store_true",
        help="Do not automatically open the default browser",
    )
    p_db.add_argument(
        "--no-public", action="store_true",
        help="Do not generate a public access link on startup",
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
