from concurrent.futures import ThreadPoolExecutor
from itertools import count
import json
import os
from pathlib import Path
from statistics import median
import subprocess
from threading import Barrier
from time import perf_counter_ns

hw, thermal, edac = map(Path, ("/sys/class/hwmon", "/sys/class/thermal", "/sys/devices/system/edac"))

# ClickHouse 26.10 src/Common/AsynchronousMetrics.cpp, lines 215-375.
def devices(root, pattern, names):
    for i in count():
        files = [root / pattern.format(i) / name for name in names]
        if any(p.exists() for p in files):
            yield files
        elif i:
            break

def sensors():
    for temp, in devices(thermal, "thermal_zone{}", ["temp"]):
        yield temp
    for name, in devices(hw, "hwmon{}", ["name"]):
        yield name
        for i in count():
            label = name.with_name(f"temp{i}_label")
            value = name.with_name(f"temp{i}_input")
            if value.exists():
                if label.exists():
                    yield label
                yield value
            elif i and not label.exists():
                break
    for files in devices(edac, "mc/mc{}", ["ce_count", "ue_count"]):
        yield from (p for p in files if p.exists())

paths = list(sensors())
for root in (hw, thermal, edac):
    print(root, "files", sum(root in p.parents for p in paths))

def scan(_):
    barrier.wait()
    start = perf_counter_ns()
    results = []
    for path in paths:
        before = perf_counter_ns()
        error = None
        try:
            with path.open("rb") as f:
                os.pread(f.fileno(), 4096, 0)
        except OSError as exc:
            error = exc.errno
        results.append((round((perf_counter_ns()-before)/1e6, 3), error))
    return (perf_counter_ns()-start)/1e6, results

for n in (1, 8):
    barrier = Barrier(n)
    with ThreadPoolExecutor(n) as pool:
        runs = list(pool.map(scan, range(n)))
    for i, path in enumerate(paths):
        print(n, path, "ms,errno", [r[i] for _, r in runs])
    print(n, "readers total ms per scan", [round(t, 3) for t, _ in runs])

scratch = Path(os.environ["TEST_SCRATCH"])
Path(".local").symlink_to(scratch, target_is_directory=True)
log = scratch / "phases.jsonl"
os.environ["TOKENLAYER_CH_TIMING_FILE"] = str(log)
times = {"visible": [], "hidden": []}
for i in range(10):
    for case in times:
        mounted = []
        try:
            if case == "hidden":
                for root in (hw, thermal, edac):
                    if root.is_dir():
                        subprocess.run(["sudo", "mount", "-t", "tmpfs", "-o", "ro,nosuid,nodev,noexec", "tmpfs", root], check=True)
                        mounted.append(root)
                assert not list(sensors()), "sensor files still visible"
            else:
                assert list(sensors()) == paths, "sensor list changed"
            log.write_text("")
            subprocess.run(["bun", "-e", 'import {startLocalClickHouse} from "./src/lib/local-clickhouse"; const server = await startLocalClickHouse(); await server.stop()'], check=True)
            rows = list(map(json.loads, log.read_text().splitlines()))
            assert [r["phase"] for r in rows if r["phase"] in ("spawn", "ready")] == ["spawn", "ready"], rows
            ms = next(r["ms"] for r in rows if r["phase"] == "ready")
            times[case].append(ms)
            print(case, i+1, "expected green got green ready ms", ms)
        finally:
            for root in reversed(mounted):
                subprocess.run(["sudo", "umount", root], check=True)
for case, values in times.items():
    print(case, "median ms", median(values), "range", min(values), max(values))
print("20/20 starts green", len(paths), "sensor files")
