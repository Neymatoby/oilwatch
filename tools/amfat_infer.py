#!/usr/bin/env python3
"""OilWatch adapter for an externally supplied, authorized AMFAT checkout.

The upstream architecture is intentionally not copied into this repository.
Set AMFAT_MODEL_DIR to a directory containing amfat_arch.py and run this file
inside the separately prepared PyTorch/BasicSR environment.
"""

from __future__ import annotations

import argparse
import importlib.util
import os
from pathlib import Path


def _load_architecture(model_dir: Path):
    architecture = model_dir / "amfat_arch.py"
    if not architecture.is_file():
        raise FileNotFoundError(f"Authorized AMFAT architecture not found: {architecture}")
    spec = importlib.util.spec_from_file_location("oilwatch_external_amfat_arch", architecture)
    if spec is None or spec.loader is None:
        raise RuntimeError("Could not load the AMFAT architecture module")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.AMFAT


def _positions(length: int, patch: int, overlap: int) -> list[int]:
    if length <= patch:
        return [0]
    stride = patch - overlap
    positions = list(range(0, length - patch + 1, stride))
    if positions[-1] != length - patch:
        positions.append(length - patch)
    return positions


def main() -> None:
    parser = argparse.ArgumentParser(description="Run authorized AMFAT x4 inference on one RGB tile")
    parser.add_argument("--input", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--weights", required=True, type=Path)
    parser.add_argument("--scale", type=int, default=4, choices=[4])
    parser.add_argument("--patch-size", type=int, default=96)
    parser.add_argument("--overlap", type=int, default=16)
    args = parser.parse_args()

    import numpy as np
    import torch
    import torch.nn.functional as functional
    from PIL import Image

    if args.patch_size % 8 or args.patch_size < 48:
        raise ValueError("patch-size must be a multiple of the AMFAT window size 8 and at least 48")
    if not 0 <= args.overlap < args.patch_size // 2:
        raise ValueError("overlap must be non-negative and less than half the patch size")
    if not torch.cuda.is_available():
        raise RuntimeError("CUDA is required for interactive AMFAT tile inference")

    model_dir = Path(os.environ.get("AMFAT_MODEL_DIR", "")).expanduser()
    model_class = _load_architecture(model_dir)
    model = model_class(
        img_size=args.patch_size,
        patch_size=1,
        in_chans=3,
        embed_dim=180,
        depths=(6, 6, 6, 6, 6, 6),
        num_heads=(6, 6, 6, 6, 6, 6),
        window_size=8,
        compress_ratio=9,
        squeeze_factor=30,
        conv_scale=0.01,
        overlap_ratio=0.5,
        mlp_ratio=2.0,
        qkv_bias=True,
        drop_rate=0.0,
        attn_drop_rate=0.0,
        drop_path_rate=0.1,
        ape=False,
        patch_norm=True,
        use_checkpoint=False,
        upscale=4,
        img_range=1.0,
        upsampler="pixelshuffle",
        resi_connection="1conv",
    )

    checkpoint = torch.load(args.weights, map_location="cpu", weights_only=False)
    if isinstance(checkpoint, dict):
        state_dict = checkpoint.get("params_ema", checkpoint.get("params", checkpoint))
    else:
        state_dict = checkpoint
    state_dict = {key.removeprefix("module."): value for key, value in state_dict.items()}
    model.load_state_dict(state_dict, strict=True)
    model.eval().cuda()

    rgb = np.asarray(Image.open(args.input).convert("RGB"), dtype=np.float32) / 255.0
    source = torch.from_numpy(rgb).permute(2, 0, 1).unsqueeze(0)
    _, _, height, width = source.shape
    output = torch.zeros((1, 3, height * 4, width * 4), dtype=torch.float32)
    weights = torch.zeros_like(output)

    with torch.inference_mode():
        for top in _positions(height, args.patch_size, args.overlap):
            for left in _positions(width, args.patch_size, args.overlap):
                patch = source[:, :, top:top + args.patch_size, left:left + args.patch_size]
                patch_height, patch_width = patch.shape[-2:]
                pad_height = (-patch_height) % 8
                pad_width = (-patch_width) % 8
                if pad_height or pad_width:
                    patch = functional.pad(patch, (0, pad_width, 0, pad_height), mode="reflect")
                reconstructed = model(patch.cuda(non_blocking=True)).clamp_(0, 1).cpu()
                reconstructed = reconstructed[:, :, :patch_height * 4, :patch_width * 4]
                out_top, out_left = top * 4, left * 4
                out_bottom, out_right = out_top + patch_height * 4, out_left + patch_width * 4
                output[:, :, out_top:out_bottom, out_left:out_right] += reconstructed
                weights[:, :, out_top:out_bottom, out_left:out_right] += 1

    result = (output / weights.clamp_min_(1)).squeeze(0).permute(1, 2, 0).numpy()
    encoded = Image.fromarray(np.rint(result * 255).astype(np.uint8), "RGB")
    args.output.parent.mkdir(parents=True, exist_ok=True)
    encoded.save(args.output, "PNG", optimize=True)


if __name__ == "__main__":
    main()
