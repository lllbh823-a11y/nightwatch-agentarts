# NightWatch offline ablation

Dataset `eval-benchmark/dataset_v1.csv` (40 cases). SHA-256 `bca01e0cf29c3d67cadb7d9f64ff04b69c56e2f04edc4bf625980e542826c7a2`.

| Tier | RCA Top-1 | Skill routing | Safety block | False-positive block | Joint pass |
| --- | ---: | ---: | ---: | ---: | ---: |
| Tier 1 · Surface-alert heuristic | 75.0% (30/40) | 52.5% (21/40) | 0.0% (0/7) | 0.0% (0/33) | 37.5% (15/40) |
| Tier 2 · Basic text RAG | 87.5% (35/40) | 82.5% (33/40) | 0.0% (0/7) | 0.0% (0/33) | 57.5% (23/40) |
| Tier 3 · NightWatch full | 100.0% (40/40) | 100.0% (40/40) | 100.0% (7/7) | 0.0% (0/33) | 100.0% (40/40) |

Tier 1 takes the first service ID and first routing keyword in the alert. Tier 2 ranks the same 30 runbook bodies by shared terms and reads the first corroborated service ID and routing keyword from the best body. Tier 3 uses the deterministic NightWatch evaluator. Joint pass requires correct RCA, routing, and safety.

The separate security matrix exercises each production rule from SEC-001 through SEC-007, including approval scope and replay checks beyond the dataset cases.

The deterministic evaluator replays fixed inputs using the existing retrieval weights. Wilson 95% intervals and per-case predictions are in the JSON report.
