import { appendFileSync } from "node:fs";
import { relative } from "node:path";
import type { FullConfig, Reporter, Suite, TestCase } from "@playwright/test/reporter";

/**
 * Makes a test that passed only on a retry visible, without failing the run.
 *
 * CI retries a failed test twice (playwright.config.ts), so a flaky test
 * goes green and the job with it; the only trace was a "flaky" count in the
 * list reporter's last lines, which nobody reads on a green run. This writes
 * each one to the job summary (GITHUB_STEP_SUMMARY) and as a warning
 * annotation, which GitHub shows on the run and on the pull request.
 *
 * Outside GitHub Actions it prints the same list to the console.
 */
export default class FlakyReporter implements Reporter {
  private root: Suite | null = null;

  onBegin(_config: FullConfig, suite: Suite): void {
    this.root = suite;
  }

  onEnd(): void {
    const flaky = this.root?.allTests().filter((t) => t.outcome() === "flaky") ?? [];
    if (flaky.length === 0) return;

    const line = (t: TestCase) => {
      const project = t.parent.project()?.name ?? "";
      // From webapp/, where every workflow runs Playwright: e2e/<file>.
      const file = relative(process.cwd(), t.location.file);
      const title = t.titlePath().slice(3).join(" › ") || t.title;
      const tries = t.results.length;
      return { project, file, at: `${file}:${t.location.line}`, title, tries };
    };
    const rows = flaky.map(line);

    console.log(`\n${rows.length} flaky: passed only after a retry`);
    for (const r of rows) console.log(`  [${r.project}] ${r.at} › ${r.title} (try ${r.tries})`);

    if (process.env.GITHUB_ACTIONS === "true") {
      for (const r of rows) {
        // Workflow commands are one line; the title is data, so escape it.
        const msg = `[${r.project}] ${r.title} passed only on try ${r.tries}`.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
        console.log(`::warning file=webapp/${r.file},line=${r.at.split(":").pop()},title=Flaky test::${msg}`);
      }
    }
    const summary = process.env.GITHUB_STEP_SUMMARY;
    if (summary) {
      const cell = (s: string) => s.replace(/\|/g, "\\|");
      appendFileSync(
        summary,
        `### ${rows.length} flaky test${rows.length === 1 ? "" : "s"}: passed only after a retry\n\n` +
          "| Project | Test | Where | Passed on try |\n|---|---|---|---|\n" +
          rows.map((r) => `| ${r.project} | ${cell(r.title)} | \`${r.at}\` | ${r.tries} |`).join("\n") +
          "\n\n",
      );
    }
  }

  printsToStdio(): boolean {
    return false;
  }
}
