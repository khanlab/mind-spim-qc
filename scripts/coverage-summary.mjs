// The unit test coverage totals as a Markdown table (for the CI run page).
//   npm run coverage && node scripts/coverage-summary.mjs >> "$GITHUB_STEP_SUMMARY"
import { existsSync, readFileSync } from "node:fs";

const path = "coverage/coverage-summary.json";
if (!existsSync(path)) process.exit(0);
const t = JSON.parse(readFileSync(path, "utf8")).total;
const rows = ["lines", "statements", "functions", "branches"].map((k) => `| ${k} | ${t[k].pct}% | ${t[k].covered} / ${t[k].total} |`);
console.log(["### Unit test coverage", "", "| | covered | |", "|---|---|---|", ...rows].join("\n"));
