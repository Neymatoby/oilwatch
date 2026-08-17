"""Build the public-reference Nigeria infrastructure layer from versioned sources.

The output is a monitoring/visualisation layer, not a surveyed right-of-way map.
GEM route geometry is retained verbatim and every feature carries provenance.
"""
from __future__ import annotations

import json
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BASE = ROOT / "dashboard/data/nigeria_infrastructure.geojson"
ROUTES = ROOT / "vendor/gem-pipeline-routes/data/individual-routes"

KNOWN = {
    "P0487": ("Oben–Geregu Gas Pipeline", "natural_gas", "operating"),
    "P0618": ("Warri–Kaduna Pipeline", "crude_oil", "public_route_reference"),
    "P7930": ("Zaria–Gusau Products Pipeline", "refined_products", "public_route_reference"),
    "P7931": ("Lagos–Kano Products Pipeline", "refined_products", "public_route_reference"),
    "P7932": ("Kaduna–Maiduguri Products Pipeline", "refined_products", "public_route_reference"),
    "P7934": ("Ore–Edo/Ekiti Products Pipeline", "refined_products", "public_route_reference"),
    "P7935": ("Ughelli–Forcados Pipeline", "crude_oil", "public_route_reference"),
    "P7937": ("Port Harcourt–Enugu Products Pipeline", "refined_products", "public_route_reference"),
    "P7939": ("Enugu–Yola Products Pipeline", "refined_products", "public_route_reference"),
}

# Routes whose geometry is clearly Nigeria-centred. Cross-border routes that only
# clip the bounding box are deliberately omitted.
GAS_IDS = [
    "P0438", "P0461", "P0486", "P0487", "P0488", "P0489", "P0490",
    "P1877", "P1878", "P1879", "P1881", "P1885", "P1887", "P1888",
    "P1889", "P1892", "P1893", "P2256", "P2667", "P3340",
]
LIQUID_IDS = [
    "P0534", "P0612", "P0613", "P0614", "P0615", "P0616", "P0617",
    "P0618", "P0619", "P0620", "P0621", "P0622", "P0623", "P0624",
    "P0625", "P0626", "P0627", "P0628", "P2257", "P7930", "P7931",
    "P7932", "P7934", "P7935", "P7937", "P7939",
]


def load_route(kind: str, project_id: str) -> dict:
    path = ROUTES / kind / f"{project_id}.geojson"
    data = json.loads(path.read_text(encoding="utf-8"))
    geometries = [f.get("geometry") for f in data.get("features", []) if f and f.get("geometry")]
    if not geometries:
        raise ValueError(f"No geometry in {path}")
    geometry = geometries[0] if len(geometries) == 1 else {
        "type": "GeometryCollection", "geometries": geometries
    }
    props = {}
    for feature in data.get("features", []):
        if feature:
            props.update(feature.get("properties") or {})
    return {"geometry": geometry, "source_properties": props}


def feature(kind: str, project_id: str) -> dict:
    route = load_route(kind, project_id)
    default_type = "natural_gas" if kind == "gas-pipelines" else "pipeline_unspecified_liquid"
    name, pipe_type, status = KNOWN.get(
        project_id,
        (f"GEM Nigeria corridor {project_id}", default_type, "status_not_verified"),
    )
    source_props = route["source_properties"]
    if source_props.get("PipelineNa") or source_props.get("PipelineName"):
        name = source_props.get("PipelineNa") or source_props.get("PipelineName")
        status = source_props.get("Status") or status
    return {
        "type": "Feature",
        "properties": {
            "name": name,
            "category": "pipeline",
            "type": pipe_type,
            "status": status,
            "gem_project_id": project_id,
            "geometry_accuracy": "GEM published route geometry",
            "confidence_score": 0.90,
            "source": "Global Energy Monitor pipeline-routes repository",
            "source_release": "repository snapshot 2026-08-14",
            "source_url": "https://github.com/GlobalEnergyMonitor/pipeline-routes",
            "use_limit": "Public monitoring reference; not surveyed right-of-way",
        },
        "geometry": route["geometry"],
    }


def main() -> None:
    current = json.loads(BASE.read_text(encoding="utf-8"))
    nodes = [f for f in current["features"] if f.get("geometry", {}).get("type") == "Point"]
    routes = [feature("gas-pipelines", pid) for pid in GAS_IDS]
    routes += [feature("liquid-pipelines", pid) for pid in LIQUID_IDS]

    # AKK spans two GEM route files. Preserve each route as a section in one
    # feature, and use the newer NNPC report only for project status.
    akk_a = load_route("gas-pipelines", "P4185")["geometry"]
    akk_b = load_route("gas-pipelines", "P1313")["geometry"]
    routes.append({
        "type": "Feature",
        "properties": {
            "name": "Ajaokuta–Kaduna–Kano Gas Pipeline",
            "short_name": "AKK",
            "category": "pipeline",
            "type": "natural_gas",
            "status": "mainline_welded_precommissioning_in_progress",
            "status_as_of": "2026-03-31",
            "length_km": 614,
            "gem_project_ids": ["P4185", "P1313"],
            "geometry_accuracy": "GEM published route geometry",
            "confidence_score": 0.95,
            "source": "GEM geometry; NNPC Monthly Report March 2026 status",
            "source_url": "https://cms1977.nnpcgroup.com/uploads/NNPC_Monthly_Report_March_2026_v1_c7710326d1.pdf",
            "use_limit": "Public monitoring reference; not surveyed right-of-way",
        },
        "geometry": {"type": "GeometryCollection", "geometries": [akk_a, akk_b]},
    })

    current["metadata"].update({
        "compiled": date.today().isoformat(),
        "geometry_policy": "GEM route geometry is retained verbatim; nodes are public-reference coordinates.",
        "validation_status": "Routes at >=0.90 confidence have source geometry. Unknown project names/statuses remain explicitly unverified.",
        "accuracy_target": "90% source/completeness confidence; not positional survey accuracy",
        "feature_count": len(routes) + len(nodes),
    })
    current["features"] = routes + nodes
    BASE.write_text(json.dumps(current, indent=2), encoding="utf-8")


if __name__ == "__main__":
    main()
