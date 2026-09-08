"""
analysis — Thermal analysis and reporting sub-package.

Modules
-------
- ``thermal_analysis`` — per-site anomaly detection, stats, baseline comparison
- ``leak_analysis``    — Sentinel-2 pipeline leak and spill buffer detection
- ``report``           — JSON report generation and aggregation
"""

from analysis import leak_analysis, report, thermal_analysis

__all__ = [
    "thermal_analysis",
    "leak_analysis",
    "report",
]
