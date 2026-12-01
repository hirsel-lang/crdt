import json
import sys

# The kernel reaches no authority: every export of hirsel.ai/crdt@1 is pure.
with open(sys.argv[1], encoding="utf-8") as source:
    card = json.load(source)

packages = card["packages"]
if len(packages) != 1 or packages[0]["id"] != "hirsel.ai/crdt@1":
    raise SystemExit("expected one crdt binding")
package = packages[0]["card"]
if package["verdict"] != "pure":
    raise SystemExit(f"crdt authority changed: {package['verdict']}")
for export, reach in package["reached"].items():
    if reach["kinds"] or reach["unresolved"] is not None or reach["contained"] or reach["provided"]:
        raise SystemExit(f"unexpected authority in {export}: {reach}")
print(f"audit: hirsel.ai/crdt@1 pure across {len(package['reached'])} exports")
