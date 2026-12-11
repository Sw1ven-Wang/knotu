import { appendFileSync, readFileSync } from 'node:fs';
import { relative } from 'node:path';
import { stripVTControlCharacters } from 'node:util';

const file = process.argv[2];
const summaryFile = process.env.GITHUB_STEP_SUMMARY;
if (!file || !summaryFile) process.exit(0);
const rows = ['### Vitest failure summary', ''];
const html = value =>
  stripVTControlCharacters(String(value)).replace(/[&<>]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[char]);
try {
  const report = JSON.parse(readFileSync(file, 'utf8'));
  const failed = report.testResults.flatMap(suite =>
    suite.assertionResults.filter(test => test.status === 'failed').map(test => ({ suite, test })),
  );
  rows.push(`${report.numFailedTests} failed, ${report.numPassedTests} passed.`, '');
  for (const { suite, test } of failed.slice(0, 25)) {
    const lines = (test.failureMessages ?? []).flatMap(message => stripVTControlCharacters(message).split('\n'));
    const headline = lines.find(line => /^\s*(?:Error:|AssertionError:|TypeError:|ReferenceError:)/.test(line));
    const location = lines.find(line => /^\s*❯/.test(line));
    const detail = [headline?.slice(0, 360), location?.slice(0, 200)].filter(Boolean).join('\n');
    rows.push(`<details><summary>${html(relative(process.cwd(), suite.name))} · ${html(test.fullName)}</summary>`,
      `<pre>${html(detail || 'See the job test step for the diagnostic.')}</pre></details>`, '');
  }
} catch {
  rows.push('Vitest did not write its report. See the failed job step for build, lint or startup diagnostics.');
}
appendFileSync(summaryFile, rows.join('\n') + '\n');
