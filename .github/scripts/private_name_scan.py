"""The documentation audit's private-name scan and path mask (docs_audit.py imports them from here).

Kept apart from docs_audit.py so //.github/scripts:private_name_contract_test can run contracts/private-name-v1's cases
against exactly this code without the audit's other imports. The scan is at the contract's `substring` level (the name
in any case, inside other words too, which the word rule alone would miss); `shown` leaves no occurrence. A finding
names its file, line and rule only, never the text that matched, because CI logs are public.

Standard library only.
"""

from __future__ import annotations

import re
from collections.abc import Callable, Iterable

# The private application's name, built like test_private_release_workflow.py so that no public file spells it.
PRIVATE_TERM = "quan" + "t"
PRIVATE_WORD = re.compile(rf"(?<![A-Za-z0-9_]){PRIVATE_TERM}(?![A-Za-z0-9_])", re.IGNORECASE)
PRIVATE_SUBSTRING = re.compile(PRIVATE_TERM, re.IGNORECASE)
PRIVATE_NAME_RULES = {
    "private application name (word)": PRIVATE_WORD,
    "private application name (substring)": PRIVATE_SUBSTRING,
}


def shown(path: str) -> str:
    """A path safe to print: a file named after the private application does not spell it in logs."""
    return PRIVATE_SUBSTRING.sub("***", path)


def findings(paths: Iterable[str], rules: dict[str, re.Pattern], read: Callable[[str], str]) -> list[str]:
    """`path:line: rule` for each line that matches a rule (the first that matches), never the matched text; `read`
    gives a path's text."""
    found = []
    for path in paths:
        for number, line in enumerate(read(path).splitlines(), 1):
            for rule, pattern in rules.items():
                if pattern.search(line):
                    found.append(f"{shown(path)}:{number}: {rule}")
                    break
    return found
