"""Local Chronos-2 runner for origin-only JSON. No telemetry access or model-network fallback."""
import argparse
from collections import defaultdict
import hashlib
from importlib import metadata
import json
import math
import os
from pathlib import Path
import platform
import resource
import statistics
import sys
from time import perf_counter

WEIGHTS_SHA256 = "ddcda3c7508bf2528087723e98a20707cc04b7f370ae275a9fd88078ddba4f42"
CONFIG_SHA256 = "ef1143bfdc9c0376d9a056eefca46cb4b1ec3d0ffacd541ff56feb40fb708031"


def sha256(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("weights", type=Path)
    parser.add_argument("requests", type=Path)
    parser.add_argument("predictions", type=Path)
    parser.add_argument("--device", choices=["cpu", "mps"], default="cpu")
    args = parser.parse_args()
    raw = args.requests.read_bytes()
    items = json.loads(raw)["items"]
    batches = defaultdict(list)
    seen = set()
    for item in items:
        item_id, steps, values = item["id"], item["steps"], item["values"]
        if (set(item) != {"id", "steps", "values"} or type(item_id) is not int or
                item_id < 0 or item_id in seen or type(steps) is not int or not 1 <= steps <= 720 or
                not 4 <= len(values) <= 168 or values[-1] is None or
                sum(value is not None for value in values) < 4 or
                any(value is not None and (type(value) not in (int, float) or not 0 <= value <= 100)
                    for value in values)):
            raise ValueError("Invalid model request")
        seen.add(item_id)
        # One origin is one independent task. Group output lengths in 24 h increments.
        batches[math.ceil(steps / 24) * 24].append(item)

    weights = args.weights / "model.safetensors"
    config = args.weights / "config.json"
    if sha256(weights) != WEIGHTS_SHA256 or sha256(config) != CONFIG_SHA256:
        raise ValueError("Unpinned model files")
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["HF_HUB_DISABLE_IMPLICIT_TOKEN"] = "1"
    os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"
    import torch
    from chronos import Chronos2Pipeline

    torch.set_num_threads(2)
    if args.device == "mps" and not torch.backends.mps.is_available():
        raise RuntimeError("MPS is unavailable")

    def sync():
        if args.device == "mps":
            torch.mps.synchronize()

    def memory():
        return resource.getrusage(resource.RUSAGE_SELF).ru_maxrss * (1 if sys.platform == "darwin" else 1024)

    started = perf_counter()
    model = Chronos2Pipeline.from_pretrained(str(args.weights.resolve()), device_map=args.device,
        dtype=torch.float32, local_files_only=True, trust_remote_code=False, use_safetensors=True)
    sync()
    load_seconds = perf_counter() - started

    def predict(contexts, steps):
        tensors = [torch.tensor([float("nan") if p is None else p for p in context]) for context in contexts]
        quantiles, _ = model.predict_quantiles(tensors, prediction_length=steps, quantile_levels=[.5],
            cross_learning=False, batch_size=16, context_length=168, limit_prediction_length=True)
        sync()
        return [q[0, :, 0].cpu().tolist() for q in quantiles]

    probe = [[12.0 + (i % 4) for i in range(48)]]
    timing = []
    for _ in range(6):
        started = perf_counter()
        predict(probe, 24)
        timing.append(perf_counter() - started)
    probe_peak = memory()
    predictions = []
    started = perf_counter()
    for steps, batch in sorted(batches.items()):
        for i in range(0, len(batch), 16):
            chunk = batch[i:i+16]
            outputs = predict([item["values"] for item in chunk], steps)
            if len(outputs) != len(chunk):
                raise RuntimeError("Incomplete model batch")
            for item, values in zip(chunk, outputs):
                predictions.append({"id": item["id"],
                                    "levels": [v if math.isfinite(v) else None for v in values[:item["steps"]]]})
    inference_seconds = perf_counter() - started
    metrics = {
        "device": args.device,
        "architecture": platform.machine(),
        "python": platform.python_version(),
        "chronos": metadata.version("chronos-forecasting"),
        "torch": metadata.version("torch"),
        "transformers": metadata.version("transformers"),
        "threads": torch.get_num_threads(),
        "weightsBytes": weights.stat().st_size,
        "configBytes": config.stat().st_size,
        "loadSeconds": load_seconds,
        "probeColdSeconds": timing[0],
        "probeWarmMedianSeconds": statistics.median(timing[1:]),
        "probeWarmMaxSeconds": max(timing[1:]),
        "probePeakRssBytes": probe_peak,
        "totalPeakRssBytes": memory(),
        "inferenceSeconds": inference_seconds,
        "requests": len(items),
        "meanSecondsPerRequest": inference_seconds / len(items) if items else None,
        "revision": "29ec3766d36d6f73f0696f85560a422f50e8498c",
    }
    os.umask(0o077)
    with args.predictions.open("x") as stream:
        json.dump({"requestSha256": hashlib.sha256(raw).hexdigest(),
                   "items": predictions, "metrics": metrics}, stream, allow_nan=False)
    print(json.dumps(metrics))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        # Library exceptions can contain paths or contents of the source file.
        print("Offline Chronos run failed: " + type(exc).__name__, file=sys.stderr)
        sys.exit(1)
