// Fails the Tests job unless every test ran in one of its runs: see
// testRunReport.ts. Usage: check-test-run.ts <without-redis|redis> <report.json>
import { main } from "./testRunReport";

process.exitCode = main(process.argv.slice(2));
