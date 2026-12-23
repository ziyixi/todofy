"""Compile flow definitions and their original text into the Worker bundle."""

import json
import sys
from pathlib import Path
from typing import Any, ClassVar

import yaml
from yaml.nodes import MappingNode


class FlowLoader(yaml.SafeLoader):
    """Keep dates as text, with the same field syntax and values the Worker reads."""

    yaml_implicit_resolvers: ClassVar[dict[Any, Any]] = {
        key: [(tag, regex) for tag, regex in rules if tag != "tag:yaml.org,2002:timestamp"]
        for key, rules in yaml.SafeLoader.yaml_implicit_resolvers.items()
    }

    def construct_mapping(self, node: MappingNode, deep: bool = False) -> dict[str, Any]:
        result: dict[str, Any] = {}
        for key, value in node.value:
            name = self.construct_object(key, deep=deep)
            if not isinstance(name, str):
                raise TypeError(f"{key.start_mark}: expected a field name")
            if name in result:
                raise ValueError(f"{key.start_mark}: duplicate field {name}")
            result[name] = self.construct_object(value, deep=deep)
        return result


def definition(path: Path) -> dict[str, Any]:
    text = path.read_bytes().decode("utf-8")
    parsed = yaml.load(text, Loader=FlowLoader)
    if not isinstance(parsed, dict) or parsed.get("flow") != path.stem:
        raise ValueError(f"{path}: expected flow: {path.stem}")
    return {"id": path.stem, "text": text, "parsed": parsed}


def main() -> None:
    output, *files = map(Path, sys.argv[1:])
    rows = [definition(file) for file in sorted(files)]
    output.write_text(json.dumps(rows, ensure_ascii=False, allow_nan=False, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
