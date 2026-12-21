# Model availability and monthly estimates

Branch: none
Status: follow-up
Updated: 2026-12-21
Area: model-router, dashboard
Check: owner: compare Home and Router with the current budget file and observe all three callers

- Compare provider and caller estimates with the limits in `model-router/worker/src/budget.json`. Verify that
  Home shows the OpenAI and Gemini monthly estimates without a spend warning while every caller is below its
  limit. Check for zero configuration drift and migration evidence for the Claude and Gemini start-time indexes.
- Verify Todofy and Mailsort can select their saved models and efforts and complete calls. Observe a normal
  Newsletter run with its expected models. Check the gateway login status after a call.
- Record only a result or a fixed code here. Keep amounts and request content out of the handoff.
