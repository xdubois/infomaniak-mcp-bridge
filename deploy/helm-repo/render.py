"""Refresh the local preview, or render a packaged chart to stdout for Pages."""

from html import escape
import json
from pathlib import Path
import re
import subprocess
import sys

page = Path(__file__).with_name("index.html")
chart = sys.argv[1] if len(sys.argv) > 1 else page.parent.parent / "helm"


def show(field, *args):
    return subprocess.check_output(["helm", "show", field, chart, *args], text=True)


def flatten(values, prefix=""):
    for name, value in values.items():
        key = prefix + name
        if isinstance(value, dict) and value:
            yield from flatten(value, key + ".")
        else:
            yield key, value


def inline(text):
    text = re.sub(r"`([^`]+)`", r"<code>\1</code>", escape(text, quote=False))
    return text.replace("**Required.**", "<strong>Required.</strong>")


def reference(version):
    yield f'<h2>Chart values <small>v{version}</small></h2>'
    if version in ("0.1.0", "0.2.0"):
        # These releases predate the README tables.
        yield f'<pre><code>{escape(show("values"), quote=False)}</code></pre>'
        return

    # Use Helm's YAML parser so the reference matches the values Helm installs.
    defaults = dict(flatten(json.loads(show("values", "--jsonpath", "{$}"))))
    types = {str: "string", list: "list", dict: "object", int: "int", bool: "bool"}
    section = show("readme").partition("\n## Values\n")[2].partition("\n## ")[0]
    for group in section.split("\n### ")[1:]:
        title, _, content = group.partition("\n")
        yield f"<table><caption>{escape(title)}</caption>"
        yield "<thead><tr><th>Key</th><th>Default</th><th>Description</th></tr></thead><tbody>"
        for line in content.splitlines():
            if not line.startswith("| `"):
                continue
            key, kind, default, description = (part.strip() for part in line.strip("|").split("|"))
            name = key.strip("`")
            if name not in defaults:
                sys.exit(f"Unknown or duplicate chart value in README.md: {name}")
            value = defaults.pop(name)
            if kind != types[type(value)] or json.dumps(value, separators=(",", ":")) != default.strip("`"):
                sys.exit(f"Outdated type or default in README.md: {name}")
            yield (f'<tr><th scope="row">{inline(key)}<small>{escape(kind)}</small></th>'
                   f'<td>{inline(default)}</td><td>{inline(description)}</td></tr>')
        yield "</tbody></table>"
    if defaults:
        sys.exit(f"Undocumented chart values in README.md: {', '.join(defaults)}")


version = re.search(r"^version: (\d+\.\d+\.\d+)$", show("chart"), re.M)[1]
before, rest = page.read_text().split("<!-- BEGIN chart values -->\n")
_, after = rest.split("<!-- END chart values -->")
if version in ("0.1.0", "0.2.0"):
    # The setup guide at these tags creates bridge-secrets.
    before = before.replace("helm install infomaniak-mcp-bridge ", "helm install bridge ")
values = "\n".join(reference(version))
html = f"{before}<!-- BEGIN chart values -->\n{values}\n<!-- END chart values -->{after}"
if len(sys.argv) == 1:
    page.write_text(html)
else:
    sys.stdout.write(html)
