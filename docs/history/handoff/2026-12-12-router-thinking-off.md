# Model Router: run Claude Haiku without thinking

Branch: claude/project-thread-dp81qt
Status: merged
Archived: 2026-12-12

## Done

- `GenerateRequest.thinking_off` (field 10): the Claude adapter sends `thinking: {type: "disabled"}`. Only a Claude
  Haiku route takes it (its efforts, low to high, all allow thinking off); any other model is refused with
  `PARAMETER_UNSUPPORTED` before a provider call, and a conversation turn may not carry it. Batch entries use the same
  request body, so a private batch caller can turn thinking off per entry.
- Tests: the Claude adapter sends the disabled block for Haiku and refuses Opus and Sonnet without a call; the request
  check refuses every non-Haiku model. Design doc lists the field.

## Remaining

- A private batch job measures its answers with thinking off on its own sample before it uses the field.
