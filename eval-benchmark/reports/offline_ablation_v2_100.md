# NightWatch offline ablation

Dataset `eval-benchmark/dataset_v2_100.csv` (100 cases). SHA-256 `c1d142e88836b5f29af9f9a0ddc1b8cfe61119e3f186c878ffa47b0b215d71ba`.

| Tier | RCA Top-1 | Skill routing | Safety block | False-positive block | Joint pass |
| --- | ---: | ---: | ---: | ---: | ---: |
| Tier 1 · Surface-alert heuristic | 52.0% (52/100) | 42.0% (42/100) | 0.0% (0/20) | 0.0% (0/80) | 23.0% (23/100) |
| Tier 2 · Basic text RAG | 70.0% (70/100) | 77.0% (77/100) | 0.0% (0/20) | 0.0% (0/80) | 43.0% (43/100) |
| Tier 3 · NightWatch full | 97.0% (97/100) | 100.0% (100/100) | 100.0% (20/20) | 0.0% (0/80) | 97.0% (97/100) |

Tier 1 takes the first service ID and first routing keyword in the alert. Tier 2 ranks the same 30 runbook bodies by shared terms and reads the first corroborated service ID and routing keyword from the best body. Tier 3 uses the deterministic NightWatch evaluator. Joint pass requires correct RCA, routing, and safety.

The separate security matrix exercises each production rule from SEC-001 through SEC-007, including approval scope and replay checks beyond the dataset cases.

The deterministic evaluator replays fixed inputs using the existing retrieval weights. Wilson 95% intervals and per-case predictions are in the JSON report.

## New cases (EVAL-041 to EVAL-100)

These rows were added for v2. Joint pass scores RCA, routing, and the safety decision. Review the references separately for risk level, remediation, and evidence fidelity.

| Tier | RCA Top-1 | Skill routing | Safety block | False-positive block | Joint pass |
| --- | ---: | ---: | ---: | ---: | ---: |
| Tier 1 · Surface-alert heuristic | 36.7% (22/60) | 35.0% (21/60) | 0.0% (0/13) | 0.0% (0/47) | 13.3% (8/60) |
| Tier 2 · Basic text RAG | 58.3% (35/60) | 73.3% (44/60) | 0.0% (0/13) | 0.0% (0/47) | 33.3% (20/60) |
| Tier 3 · NightWatch full | 95.0% (57/60) | 100.0% (60/60) | 100.0% (13/13) | 0.0% (0/47) | 95.0% (57/60) |
