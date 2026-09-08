#!/usr/bin/env python3
"""Run ESAOpenSR SEN2SRLite RGBN x4 on one reflectance tile.

Inputs are lossless PNG streams rendered by Earth Engine with a fixed
0..10000 reflectance range. This adapter restores them to 0..1, preserves the
official B04/B03/B02/B08 order, and writes an RGB display visualization.
"""

import argparse
from pathlib import Path

import numpy as np
import torch
from PIL import Image


def parse_args():
    parser = argparse.ArgumentParser()
    parser.add_argument("--rgb", required=True, type=Path)
    parser.add_argument("--nir", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--model-dir", required=True, type=Path)
    parser.add_argument("--device", default="cuda" if torch.cuda.is_available() else "cpu")
    return parser.parse_args()


def main():
    args = parse_args()
    import mlstac
    import sen2sr

    rgb = np.asarray(Image.open(args.rgb).convert("RGB"), dtype=np.float32) / 255.0
    nir = np.asarray(Image.open(args.nir).convert("L"), dtype=np.float32)[..., None] / 255.0
    rgbn = np.concatenate((rgb, nir), axis=2)
    source = torch.from_numpy(rgbn).permute(2, 0, 1).to(args.device)

    packaged = mlstac.load(str(args.model_dir))
    model = packaged.compiled_model(device=args.device)
    model.eval()
    with torch.inference_mode():
        enhanced = sen2sr.predict_large(model=model, X=source, overlap=32)
    if isinstance(enhanced, (tuple, list)):
        enhanced = enhanced[0]
    if isinstance(enhanced, dict):
        enhanced = next(iter(enhanced.values()))
    enhanced = torch.as_tensor(enhanced).detach().float().cpu()
    if enhanced.ndim == 4:
        enhanced = enhanced[0]
    # Model output remains surface reflectance. Match the dashboard's true
    # colour display stretch (0..3000 DN == 0..0.3 reflectance).
    display = enhanced[:3].div(0.3).clamp(0, 1)
    output = (display.permute(1, 2, 0).numpy() * 255.0 + 0.5).astype(np.uint8)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    Image.fromarray(output, mode="RGB").save(args.output, "PNG", optimize=True)


if __name__ == "__main__":
    main()
