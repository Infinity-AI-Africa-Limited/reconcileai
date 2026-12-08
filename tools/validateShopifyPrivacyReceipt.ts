import { readFileSync, statSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { validateShopifyPrivacyDisposition } from "./shopifyPrivacyDisposition";

export interface PrivacyReceiptCliIO {
  read: (path: string) => string;
  print: (text: string) => void;
}
const MAX_RECEIPT_BYTES = 2 * 1024 * 1024;

/** Read one local screened JSON pack; no app configuration, network or live data. */
export function runPrivacyReceiptCli(
  args: string[],
  io: PrivacyReceiptCliIO
): number {
  if (args.length !== 1 || args[0].startsWith("-")) {
    io.print(
      '{"accepted":false,"errors":["usage_one_local_receipt_json_required"]}'
    );
    return 2;
  }
  try {
    const text = io.read(args[0]);
    if (Buffer.byteLength(text, "utf8") > MAX_RECEIPT_BYTES)
      throw new Error("size");
    const raw: unknown = JSON.parse(text);
    if (
      !raw ||
      typeof raw !== "object" ||
      Array.isArray(raw) ||
      Object.keys(raw).sort().join(",") !== "evidence,execution,plan"
    )
      throw new Error("pack");
    const { plan, execution, evidence } = raw as {
      plan: unknown;
      execution: unknown;
      evidence: unknown;
    };
    const result = validateShopifyPrivacyDisposition({
      plan,
      execution,
      evidence,
    });
    io.print(JSON.stringify(result));
    return result.accepted ? 0 : 1;
  } catch {
    // Never echo filesystem errors, source content, selectors or private paths.
    io.print(
      '{"accepted":false,"errors":["receipt_pack_unreadable_or_invalid"]}'
    );
    return 2;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  process.exitCode = runPrivacyReceiptCli(process.argv.slice(2), {
    read(file) {
      const stat = statSync(file);
      if (!stat.isFile() || stat.size > MAX_RECEIPT_BYTES)
        throw new Error("size");
      return readFileSync(file, "utf8");
    },
    print(text) {
      process.stdout.write(`${text}\n`);
    },
  });
}
