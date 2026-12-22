# The website relay on the service kit

Branch: claude/project-thread-dhdwco
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- The Worker that republishes the website is its own app, `website-relay/`, built from the kit's macros. The Worker's
  name, its release unit, its secret, its entry on Home and the binding Home calls are what they were.
- Its status answers through the `status` plugin; every call to GitHub and to the website has a time limit.
- `website-relay/faults` runs the released Worker, in Cloudflare's runtime and without Cloudflare: GitHub or the website
  is silent, refuses, answers garbage or loses an answer, and a daily request is still sent once.
- Deleted with it: the website's own build files for the relay, its deploy scripts, a relay case in the shared release
  code and in two reusable workflows, the `release` field of an app's Worker table, and the step that once retired the
  website's old bindings.
- `website/` stays a static Next.js site without the kit; `test_service_kit.py` checks that it declares no Worker code.
- A Worker without a login or a public host can use the generated release action.

## Checks after the merge

- Deploy releases `website-relay` and Home shows the website's sync as before, without a new item.
- The next daily run requests one publish.
