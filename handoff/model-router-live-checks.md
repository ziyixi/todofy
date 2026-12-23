# Model availability and monthly estimates

Branch: none
Status: follow-up
Updated: 2026-12-22
Area: model-router, dashboard, todofy, mailsort
Check: owner: compare Home and Router with the current budget file, and see Todofy and Mailsort complete calls

- Compare provider and caller estimates with the limits in `model-router/settings/budget.json`. Verify that
  Home shows the OpenAI and Gemini monthly estimates without a spend warning while every caller is below its
  limit.
- Todofy and Mailsort moved to their OpenAI models on 2026-12-22: verify that both complete calls with their saved models
  and efforts. Check the gateway login status after a call.
- Record only a result or a fixed code here. Keep amounts and request content out of the handoff.
