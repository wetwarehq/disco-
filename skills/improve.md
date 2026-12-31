# /improve lessons
- 2026-12-31 | update-model-routing-defaults-and-taskmodels-in | root 7c8a632d->40359070 | When changing `defaults.models.planning`, update `defaults.fallbacks.planning` so `route()` does not drop identical fallbacks, and audit callers like `src/index.ts` `researchModel` that silently reuse `planning`.
