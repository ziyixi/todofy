"""Keep the script inside a SKILL.md the same as the file beside it.

A skill saved in an account is its SKILL.md alone, so the text has to carry the script; the file is what gets linted,
type-checked and tested. After changing a script: python3 skills/embed.py
"""

from pathlib import Path

SCRIPTS = {"quota-watch": "quota.py", "tracking-doc": "track.py"}


def with_script(skill: str, name: str, script: str) -> str:
    """Return the skill's text with the script in its last code block, which starts with a line `# <name>`."""
    text, start, _ = skill.partition(f"\n```python\n# {name}\n")
    if not start:
        raise ValueError(f"SKILL.md has no code block that starts with # {name}")
    return f"{text}{start}{script}```\n"


if __name__ == "__main__":
    for folder, name in SCRIPTS.items():
        skill = Path(__file__).resolve().parent / folder / "SKILL.md"
        skill.write_text(with_script(skill.read_text(), name, (skill.parent / name).read_text()))
