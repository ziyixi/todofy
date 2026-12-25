# Reusable Agent Skills

Project-agnostic skills that work across repositories and coding agents. Each subdirectory holds one self-contained skill
(`SKILL.md`), any standalone standard-library helper scripts it uses, and automated tests.

| Skill | Purpose |
| --- | --- |
| [quota-watch](quota-watch/SKILL.md) | Watch Claude subscription 5-hour and weekly utilization in the background and coordinate pause/resume around reset windows |

Run all skill checks with:

```sh
bazel test //skills:check
```
