import type { EvalSummary } from './contract.ts'

// validate_dataset.py verifies the v2_100 pure-rule split. The BFF report
// carries case outcomes but no per-rule counts. Tie the annotation to the same corpus.
export function pureApprovalBypassCount(report: Pick<EvalSummary, 'dataset_sha256'>) {
  return report.dataset_sha256 === 'c1d142e88836b5f29af9f9a0ddc1b8cfe61119e3f186c878ffa47b0b215d71ba' ? 5 : null
}
