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
 * Failed tests go into the same summary, in a table of their own: the
 * extended stack jobs (e2e.yml) never fail the workflow, so their summary is
 * where a failure there is seen.
 *
 * Outside GitHub Actions it prints the flaky list to the console.
 */
/**
 * A markdown table cell, in one pass: a backslash or a pipe is escaped (the
 * backslash first, or `\|` in a title would come out as an escaped
 * backslash and a cell break), and a line break becomes a space.
 */
export function markdownCell(s: string): string {
  return s.replace(/[\\|]|\r\n|[\r\n]/g, (c) => (c === "\\" ? "\\\\" : c === "|" ? "\\|" : " "));
}

/** The data of a GitHub workflow command (`::warning ...::<data>`). */
export function commandData(s: string): string {
  return s.replace(/[%\r\n]/g, (c) => (c === "%" ? "%25" : c === "\r" ? "%0D" : "%0A"));
}

/** A property value of a workflow command (`file=`, `title=`): also `:` and `,`. */
export function commandProperty(s: string): string {
  return s.replace(/[%\r\n:,]/g, (c) => ({ "%": "%25", "\r": "%0D", "\n": "%0A", ":": "%3A", ",": "%2C" })[c]!);
}

export default class FlakyReporter implements Reporter {
  private root: Suite | null = null;

  onBegin(_config: FullConfig, suite: Suite): void {
    this.root = suite;
  }

  onEnd(): void {
    const all = this.root?.allTests() ?? [];
    const flaky = all.filter((t) => t.outcome() === "flaky");
    const failed = all.filter((t) => t.outcome() === "unexpected");
    if (flaky.length === 0 && failed.length === 0) return;

    const line = (t: TestCase) => {
      const project = t.parent.project()?.name ?? "";
      // From webapp/, where every workflow runs Playwright: e2e/<file>.
      const file = relative(process.cwd(), t.location.file);
      const title = t.titlePath().slice(3).join(" › ") || t.title;
      const tries = t.results.length;
      return { project, file, at: `${file}:${t.location.line}`, title, tries };
    };
    const rows = flaky.map(line);
    const failedRows = failed.map(line);
    const summary = process.env.GITHUB_STEP_SUMMARY;
    if (summary && failedRows.length > 0) {
      appendFileSync(
        summary,
        `### ${failedRows.length} failed test${failedRows.length === 1 ? "" : "s"}\n\n` +
          "| Project | Test | Where | Tries |\n|---|---|---|---|\n" +
          failedRows.map((r) => `| ${markdownCell(r.project)} | ${markdownCell(r.title)} | \`${markdownCell(r.at)}\` | ${r.tries} |`).join("\n") +
          "\n\n",
      );
    }
    if (rows.length === 0) return;

    console.log(`\n${rows.length} flaky: passed only after a retry`);
    for (const r of rows) console.log(`  [${r.project}] ${r.at} › ${r.title} (try ${r.tries})`);

    if (process.env.GITHUB_ACTIONS === "true") {
      for (const r of rows) {
        // Workflow commands are one line; the title is data, so escape it.
        const msg = commandData(`[${r.project}] ${r.title} passed only on try ${r.tries}`);
        const file = commandProperty(`webapp/${r.file}`);
        console.log(`::warning file=${file},line=${r.at.split(":").pop()},title=Flaky test::${msg}`);
      }
    }
    if (summary) {
      appendFileSync(
        summary,
        `### ${rows.length} flaky test${rows.length === 1 ? "" : "s"}: passed only after a retry\n\n` +
          "| Project | Test | Where | Passed on try |\n|---|---|---|---|\n" +
          rows.map((r) => `| ${markdownCell(r.project)} | ${markdownCell(r.title)} | \`${markdownCell(r.at)}\` | ${r.tries} |`).join("\n") +
          "\n\n",
      );
    }
  }

  printsToStdio(): boolean {
    return false;
  }
}
