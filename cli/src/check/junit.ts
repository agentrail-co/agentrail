import type { CheckRow, Extras, Report } from './report.js';

/** XML 1.0 cannot represent some characters, even as numeric references.
 * Replace those (including lone UTF-16 surrogates) before escaping markup.
 */
function xml(value: string): string {
  let clean = '';
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    clean +=
      code === 9 ||
      code === 10 ||
      code === 13 ||
      (code >= 0x20 && code <= 0xd7ff) ||
      (code >= 0xe000 && code <= 0xfffd) ||
      (code >= 0x10000 && code <= 0x10ffff)
        ? char
        : '\ufffd';
  }
  return clean
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
    .replaceAll('\t', '&#x9;')
    .replaceAll('\n', '&#xA;')
    .replaceAll('\r', '&#xD;');
}

function isFailure(check: CheckRow): boolean {
  return check.counted && check.status !== 'passed';
}

function counts(checks: readonly CheckRow[]): string {
  return `tests="${String(checks.length)}" failures="${String(checks.filter(isFailure).length)}" errors="0" skipped="${String(checks.filter((check) => !check.counted).length)}"`;
}

function testCase(check: CheckRow): string[] {
  // Use stable catalog IDs so CI can track the same check between runs.
  const tag = `    <testcase classname="agentrail.${xml(check.layer)}" name="${xml(check.id)}"`;
  if (!check.counted) {
    const reason = check.scored
      ? check.notCounted ?? check.reasonCode
      : 'emerging (not scored)';
    return [
      `${tag}>`,
      `      <skipped message="${xml(reason)}">${xml(`${check.reasonCode}: ${check.detail}`)}</skipped>`,
      '    </testcase>',
    ];
  }
  if (isFailure(check))
    return [
      `${tag}>`,
      `      <failure type="${xml(check.status)}" message="${xml(check.reasonCode)}">${xml(check.detail)}</failure>`,
      '    </testcase>',
    ];
  return [`${tag}/>`];
}

/** JUnit uses suite properties; repeat run metadata in each layer's suite
 * so consumers that import individual suites keep the local-score context.
 */
export function renderJUnit(report: Report, extras: Extras = {}): string {
  const { notCounted, ...coverage } = report.coverage;
  const properties: [string, string][] = [
    ['tool', report.tool.name],
    ['version', report.tool.version],
    ['url', report.url],
    ['targets', JSON.stringify(report.targets)],
    ['score', report.score === null ? 'not scored' : String(report.score)],
    ['grade', report.grade ?? ''],
    ['unscored', report.unscored ?? ''],
    ['comparable', String(report.comparable)],
    ['collection', report.collection],
    ...Object.entries({ ...report.profile }).map(
      ([key, value]): [string, string] => [`profile.${key}`, String(value)],
    ),
    ...Object.entries(coverage).map(
      ([key, value]): [string, string] => [`coverage.${key}`, String(value)],
    ),
    ...Object.entries(notCounted).map(
      ([key, value]): [string, string] => [
        `coverage.notCounted.${key}`,
        String(value),
      ],
    ),
  ];
  if (extras.baseline !== undefined)
    properties.push(['baseline', JSON.stringify(extras.baseline)]);

  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites name="Agentrail Readiness" ${counts(report.checks)}>`,
  ];
  for (const [index, layer] of report.layers.entries()) {
    const checks = report.checks.filter((check) => check.layer === layer.id);
    lines.push(
      `  <testsuite name="agentrail.${xml(layer.id)}" ${counts(checks)}>`,
      '    <properties>',
      ...properties.map(
        ([name, value]) =>
          `      <property name="${xml(name)}" value="${xml(value)}"/>`,
      ),
      '    </properties>',
      ...checks.flatMap(testCase),
    );
    if (index === 0 && typeof extras.fixPrompt === 'string')
      lines.push(`    <system-out>${xml(extras.fixPrompt)}</system-out>`);
    lines.push('  </testsuite>');
  }
  lines.push('</testsuites>');
  return `${lines.join('\n')}\n`;
}
