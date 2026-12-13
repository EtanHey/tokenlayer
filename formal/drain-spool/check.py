#!/usr/bin/env python3
"""Offline, bounded TLC checks. Matching a loss trace is not a delivery guarantee."""
import argparse
import json
from pathlib import Path
import runpy
import subprocess

HERE = Path(__file__).resolve().parent
ROUTING = HERE.parent / "hub-routing"
helpers = runpy.run_path(str(ROUTING / "check.py"))
sha, classify = helpers["sha"], helpers["classify"]


def cases():
    for name, violation in [("Current", "NoLoss"), ("Retained", None),
                            ("Evicted", "NoDuplicate"), ("Recovery", None),
                            ("Outage", "Drained")]:
        yield name, (HERE / f"{name}.cfg").read_text(), violation
    for cut in ("pop", "commit", "ack", "error"):
        yield cut, (f'SPECIFICATION Spec\nCONSTANTS Evict = FALSE Probe = "{cut}"\n'
                    'INVARIANT MissingCut\nCHECK_DEADLOCK FALSE\n'), "MissingCut"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--jar", type=Path, default=Path.home() / ".cache/tla/tla2tools.jar")
    parser.add_argument("--java", type=Path, default=Path("/opt/homebrew/opt/openjdk/bin/java"))
    args = parser.parse_args()
    pins = json.loads((ROUTING / "toolchain.json").read_text())
    jar, java = args.jar.resolve(), args.java.resolve()
    if not jar.is_file() or sha(jar) != pins["jar_sha256"]:
        raise SystemExit("JAR_PIN: missing or unverified jar. No download or TLC run.")
    pin = next((p for p in pins["java_pins"] if sha(java) == p["sha256"]), None)
    if not pin or subprocess.run([str(java), "-version"], capture_output=True, text=True,
                                 check=True, timeout=10).stderr != pin["version"]:
        raise SystemExit("JAVA_PIN")
    out = args.output.resolve()
    out.mkdir(parents=True, exist_ok=False)
    sources = ["src/drain/drain.ts", "src/drain/spool.ts", "src/lib/clickhouse.ts",
               "schema/002_proxy_usage.sql", "schema/005_views.sql"]
    identity = dict(java=pin, jar_sha256=sha(jar), classification="MODEL_ONLY",
                    sources={p: sha(HERE.parent.parent / p) for p in sources})
    (out / "identity.json").write_text(json.dumps(identity, indent=2) + "\n")
    for name, config, violation in cases():
        run = out / name
        run.mkdir()
        (run / "DrainSpool.tla").write_bytes((HERE / "DrainSpool.tla").read_bytes())
        (run / "Case.cfg").write_text(config)
        cmd = [str(java), "-Xmx512m", "-XX:+UseParallelGC", "-cp", str(jar), "tlc2.TLC",
               "-workers", "1", "-seed", "1", "-fp", "0", "-config", "Case.cfg", "DrainSpool.tla"]
        with (run / "tlc.log").open("w") as log:
            result = subprocess.run(cmd, cwd=run, stdout=log, stderr=subprocess.STDOUT, timeout=90)
        ok, counts = classify(result.returncode, (run / "tlc.log").read_text(), violation,
                              temporal=violation == "Drained")
        receipt = dict(command=cmd, exit=result.returncode, expected_violation=violation,
                       matched=ok, counts=counts)
        (run / "receipt.json").write_text(json.dumps(receipt, indent=2) + "\n")
        print(name, receipt)
        if not ok:
            raise SystemExit(f"{name}: unmatched TLC result, see {run / 'tlc.log'}")


if __name__ == "__main__":
    main()
