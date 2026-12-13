import { readScreenedJson } from "../tools/screenedJsonFile";
import { checkRecoveryEvidence, checkRuntimeEvidence, type ShopifyGateCandidate } from "../tools/shopifyGateEvidence";

const USAGE = "Usage: check-shopify-gate-evidence.ts runtime <screened-receipt.json> <candidate.json> | recovery <screened-receipt.json>";

/**
 * Screened JSON only. Never give this CLI raw exports or secret-bearing records.
 *
 * Evidence is judged against this machine's clock, which the output names as
 * `checkedAt`. There is no way to pass another time: a back-dated run would
 * pass evidence that is no longer current, and its output would not show it.
 */
function main(): number {
  const args = process.argv.slice(2);
  const [kind, evidencePath, candidatePath] = args;
  const expectedArgs = kind === "runtime" ? 3 : kind === "recovery" ? 2 : 0;
  if (!expectedArgs || args.length !== expectedArgs) {
    console.error(USAGE);
    return 2;
  }
  const now = new Date();
  try {
    const raw = readScreenedJson(evidencePath);
    const result = kind === "recovery" ? checkRecoveryEvidence(raw, now) : checkRuntimeEvidence(raw, readScreenedJson(candidatePath) as ShopifyGateCandidate, now);
    console.log(JSON.stringify(result, null, 2));
    return result.status === "EVIDENCE_READY_FOR_PRIVATE_VERIFICATION" ? 0 : 2;
  } catch {
    // Nothing from the error is printed: the system's errors name the path,
    // and a parse error quotes the input.
    console.log(JSON.stringify({ status: "INVALID", errors: ["INVALID_SCREENED_INPUT"], checkedAt: now.toISOString(), submissionAuthorized: false, productionActionAuthorized: false }, null, 2));
    return 2;
  }
}
process.exitCode = main();
