# Example script. Whatever you print reaches ui.js in r.stdout.
# If you need packages, list them in extras/requirements.txt and press
# "Install dependencies" in Settings > Tools.
import platform
import sys

name = sys.argv[1] if len(sys.argv) > 1 else "world"
print(f"Hello, {name}. Python {platform.python_version()} on {platform.system()}.")
