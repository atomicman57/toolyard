"""Check tracked Markdown's relative file links without network access."""

import pathlib
import re
import subprocess
from urllib.parse import unquote

root = pathlib.Path(__file__).resolve().parent.parent
files = subprocess.check_output(
    ["git", "ls-files", "--cached", "--others", "--exclude-standard", "*.md"],
    cwd=root,
    text=True,
    encoding="utf-8",
).splitlines()
errors = []
for name in sorted(set(files)):
    source = root / name
    for target in re.findall(r"\[[^\]\r\n]*\]\(([^)\r\n]+)\)", source.read_text(encoding="utf-8")):
        if re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]*:", target) or target.startswith("#"):
            continue
        path = unquote(target.split("#", 1)[0])
        if not (source.parent / path).is_file():
            errors.append(f"{name}: missing link target {target}")
if errors:
    raise SystemExit("\n".join(errors))
print(f"Documentation links checked: {len(set(files))} Markdown files")
