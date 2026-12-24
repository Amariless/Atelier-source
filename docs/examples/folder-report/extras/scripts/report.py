import json
import os
import sys

totals = {}
for current, _, files in os.walk(sys.argv[1]):
    for name in files:
        try:
            size = os.path.getsize(os.path.join(current, name))
        except OSError:
            continue
        kind = os.path.splitext(name)[1].lower() or "(no extension)"
        entry = totals.setdefault(kind, {"kind": kind, "files": 0, "bytes": 0})
        entry["files"] += 1
        entry["bytes"] += size

print(json.dumps(sorted(totals.values(), key=lambda e: -e["bytes"])[:12]))
