# Agent skills

Skills for any project, not only this repository. Each folder holds one: its `SKILL.md`, the script it uses and the
script's tests. Codex and Antigravity read them here; Claude has them in the owner's account.

| Skill | What it is for |
| --- | --- |
| [quota-watch](quota-watch/SKILL.md) | A project watches the 5-hour and weekly limits of the Claude plan, stops its threads at a line and goes on after the reset, by itself |
| [tracking-doc](tracking-doc/SKILL.md) | One progress document per project on a branch of its own: the goal, the decisions, and what each thread does next; every thread and agent keeps its own section |
| [working-with-ziyi](working-with-ziyi/SKILL.md) | How to work with the owner: what to decide alone, when to ask, how to write, how several threads work at once |

## Changing one

1. Edit it here. Only what holds for every project belongs in it, and nothing private: this repository is public.
2. After a change to a script, `python3 skills/embed.py` copies it into its `SKILL.md`: an account keeps nothing but that
   file, so the text has to carry the script. `bazel test //skills:check` compares the two.
3. After the merge, Claude proposes the new text to the owner (`propose_skills`), who saves it. Until then other projects
   still use the old one.
