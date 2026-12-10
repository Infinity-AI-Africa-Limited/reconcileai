import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { checkRecoveryEvidence, checkRuntimeEvidence, type ShopifyGateCandidate } from "../tools/shopifyGateEvidence";

function readScreenedJson(path: string): unknown {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 128_000) throw new Error("unsafe_input");
    const buffer = Buffer.alloc(128_001);
    let size = 0;
    while (size < buffer.length) {
      const read = readSync(fd, buffer, size, buffer.length - size, size);
      if (!read) break;
      size += read;
    }
    if (size > 128_000) throw new Error("input_grew");
    return JSON.parse(buffer.subarray(0, size).toString("utf8"));
  } finally {
    closeSync(fd);
  }
}

/** Screened JSON only. Never give this CLI raw exports or secret-bearing records. */
function main(): number {
  const [kind, evidencePath, candidatePath, nowText] = process.argv.slice(2);
  if (!evidencePath || !["runtime", "recovery"].includes(kind) || (kind === "runtime" && !candidatePath)) {
    console.error("Usage: check-shopify-gate-evidence.ts runtime <screened-receipt.json> <candidate.json> [UTC-now] | recovery <screened-receipt.json> - [UTC-now]");
    return 2;
  }
  try {
    const raw = readScreenedJson(evidencePath);
    const now = nowText ? new Date(nowText) : new Date();
    const result = kind === "recovery" ? checkRecoveryEvidence(raw, now) : checkRuntimeEvidence(raw, readScreenedJson(candidatePath) as ShopifyGateCandidate, now);
    console.log(JSON.stringify(result, null, 2));
    return result.status === "EVIDENCE_READY_FOR_PRIVATE_VERIFICATION" ? 0 : 2;
  } catch {
    console.log(JSON.stringify({ status: "INVALID", errors: ["INVALID_SCREENED_INPUT"], submissionAuthorized: false, productionActionAuthorized: false }));
    return 2;
  }
}
process.exitCode = main();
