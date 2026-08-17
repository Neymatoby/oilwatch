"""Build the public-source, operationally confirmed pipeline layer.

Only systems with recent operator/official operational evidence belong here.
Geometry remains public-reference (GEM), never survey/as-built alignment.
"""

import json
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
GEM = ROOT / "vendor" / "gem-pipeline-routes" / "data" / "individual-routes"
TARGET = ROOT / "dashboard" / "data" / "active_pipelines_2026.geojson"

SYSTEMS = [
    {
        "project_id": "P0438",
        "folder": "gas-pipelines",
        "name": "Escravos–Lagos Pipeline System (ELPS)",
        "operator": "NNPC Gas Infrastructure Company (NGIC)",
        "type": "natural_gas",
        "status": "operationally_confirmed",
        "status_as_of": "2025-12-29",
        "status_evidence": "Repaired, pressure-tested and safely recommissioned; NNPC reported full operations.",
        "source": "NNPC Limited",
        "source_url": "https://nnpcgroup.com/insights/press-release-nnpc-limited-restores-escravos-lagos-pipeline",
        "operational_confidence": 0.94,
    },
    {
        "project_id": "P0461",
        "folder": "gas-pipelines",
        "name": "West African Gas Pipeline (WAGP)",
        "operator": "West African Gas Pipeline Company Limited (WAPCo)",
        "type": "natural_gas",
        "status": "operationally_confirmed",
        "status_as_of": "2026-01-31",
        "status_evidence": "Operator conducted scheduled ESD/HIPPS operational tests after 2025 maintenance and resumed transportation.",
        "source": "WAPCo",
        "source_url": "https://www.wagpco.com/",
        "operational_confidence": 0.93,
    },
]


def main():
    features = []
    for system in SYSTEMS:
        source_path = GEM / system["folder"] / f'{system["project_id"]}.geojson'
        source = json.loads(source_path.read_text(encoding="utf-8"))
        geometry = source["features"][0]["geometry"]
        properties = {key: value for key, value in system.items() if key != "folder"}
        properties.update({
            "geometry_source": "Global Energy Monitor pipeline-routes repository",
            "geometry_source_release": "2026-08-14 repository snapshot",
            "geometry_accuracy": "public-reference corridor; not survey/as-built alignment",
            "flow_claim": "recent operational confirmation; not live SCADA throughput",
            "evidence_tier": "A",
        })
        features.append({"type": "Feature", "geometry": geometry, "properties": properties})
    TARGET.write_text(json.dumps({
        "type": "FeatureCollection",
        "name": "Nigeria operationally confirmed pipeline systems",
        "metadata": {
            "compiled": "2026-08-15",
            "policy": "Requires dated 2025-2026 operator, regulator or NNPC operational evidence.",
            "warning": "Operational confirmation is not real-time flow-rate telemetry. Geometry is not survey grade.",
            "confirmed_system_count": len(features),
        },
        "features": features,
    }, indent=2), encoding="utf-8")
    print(f"Wrote {len(features)} confirmed active systems to {TARGET}")


if __name__ == "__main__":
    main()
