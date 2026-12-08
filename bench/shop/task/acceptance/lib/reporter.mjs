// A node:test reporter that writes one JSON document: every test that ran, with its file, name, outcome, duration and
// failure message. acceptance/run.mjs turns it into the per-requirement summary.
import { relative } from 'node:path';

export default async function* jsonReporter(source) {
  const tests = [];
  for await (const event of source) {
    if (event.type !== 'test:pass' && event.type !== 'test:fail') continue;
    const { data } = event;
    if (data.details?.type === 'suite') continue;
    const error = data.details?.error;
    const cause = error?.cause ?? error;
    tests.push({
      file: data.file ? relative(process.cwd(), data.file) : null,
      name: data.name,
      status: event.type === 'test:pass' ? (data.skip ? 'skipped' : 'passed') : 'failed',
      durationMs: Math.round(data.details?.duration_ms ?? 0),
      ...(event.type === 'test:fail' ? { error: String(cause?.message ?? cause ?? error).slice(0, 2000) } : {}),
    });
  }
  yield JSON.stringify({ tests }, null, 2);
}
