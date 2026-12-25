"""What a skill needs to work once it is saved as its SKILL.md alone."""

import re
import subprocess
import unittest
from pathlib import Path

import embed

ROOT = Path(__file__).parent
SKILLS = sorted(ROOT.glob("*/SKILL.md"))


class SkillTests(unittest.TestCase):
    def test_the_front_matter_names_the_folder_and_says_when_to_use_the_skill(self):
        self.assertGreaterEqual(len(SKILLS), 3)
        for path in SKILLS:
            with self.subTest(path.parent.name):
                head = re.match(r"---\nname: (\S+)\ndescription: (.+)\n---\n", path.read_text())
                assert head is not None
                self.assertEqual(head[1], path.parent.name)
                self.assertLessEqual(len(head[2]), 200)
                self.assertNotRegex(head[2], "[<>]")

    def test_the_text_carries_the_script_as_it_is_and_its_command_takes_it_out_again(self):
        for folder, name in embed.SCRIPTS.items():
            with self.subTest(folder):
                path, script = ROOT / folder / "SKILL.md", (ROOT / folder / name).read_text()
                text = path.read_text()
                self.assertEqual(text, embed.with_script(text, name, script), "run python3 skills/embed.py")
                command = re.search(r"`(sed -n .*?) > /\S+`", text)
                assert command is not None
                line = re.sub("<.*?>", '"$0"', command[1])
                taken = subprocess.check_output(["sh", "-c", line, str(path)], text=True)
                self.assertEqual(taken, f"# {name}\n{script}")


if __name__ == "__main__":
    unittest.main()
