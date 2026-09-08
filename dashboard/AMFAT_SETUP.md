# SEN2SRLite AI comparison

OilWatch uses ESAOpenSR's pretrained `SEN2SRLite NonReference_RGBN_x4` model in place of the unlicensed AMFAT release. Both the implementation and published model are CC0-1.0 licensed. The old `/api/amfat/status` and `/api/amfat/tiles/...` routes remain as compatibility aliases.

## Runtime

- Isolated Python 3.12 environment: `.sen2sr-venv`
- Official model files: `models/SEN2SRLite_RGBN`
- Inference adapter: `tools/sen2sr_infer.py`
- Inputs: Sentinel-2 L2A B04, B03, B02, and B08, normalized from 0–10000 DN to 0–1 reflectance
- Output: ×4 RGB reconstruction, displayed with the same 0–0.3 reflectance stretch as the original true-colour map

The status endpoint becomes available only after a real inference test creates `models/SEN2SRLite_RGBN/.runtime-ok`.

## Safeguards

- Requests are restricted to Nigeria and native AI tiles end at zoom 16.
- GPU inference is serialized and limited to 180 seconds per uncached source tile.
- One zoom-14 source tile becomes sixteen aligned zoom-16 tiles, cached under `tmp/sen2sr_tiles`.
- Responses identify Sentinel-2 10 m as the source and explicitly disallow analytical use of reconstructed pixels.
- The 2.5 m output is pixel spacing, not new observed ground resolution; fine details may be synthetic.
