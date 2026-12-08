# Newsletter relay through Todofy

Branch: none
Status: follow-up
Updated: 2026-12-08

## Remaining

1. Todofy's hooks host relays the newsletter's Basic-authenticated calls to Personal MCP's `NewsletterBridge`
   (binding added after Personal MCP has deployed the entrypoint): put an edition's headlines, read the feedback.
2. Newsletter puts each delivered edition's headlines and reads the active feedback before freezing a run, as a reader
   preference for selection.
3. After both are live: a delivered edition shows in `newsletter_today`, and a run frozen after feedback was added
   carries it.

Archive this file once 3 is observed.
