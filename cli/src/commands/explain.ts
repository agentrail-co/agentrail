// `agentrail explain <check-id>`: one check of the Agent Readiness catalog
// this CLI ships with. It reads only that catalog: no network, no sign-in,
// and none of the CLI's session, telemetry or update code (ESLint and
// test/check-isolation.test.ts hold it to that).
import { parseArgs } from 'node:util';

import {
  LAYER_WEIGHTS,
  catalogById,
  templatesFor,
  type CatalogEntry,
} from '@agentrail/agent-readiness';

import { CliError, EXIT, isParseArgsError, type ExitCode } from '../errors.js';

/** What `explain` writes to: nothing else of the CLI's runtime. */
export interface ExplainIo {
  readonly stdout: { write(text: string): void };
  readonly stderr: { write(text: string): void };
}

export const EXPLAIN_HELP = `Usage: agentrail explain <check-id> [options]

Explain one Agent Readiness check: its layer, whether it is scored, its
points, what it looks at, and how to fix it. Reads the catalog this CLI ships
with: no network, no account.

Check ids are the ones agentrail check prints, such as ard-catalog.

Options:
  --format <format>     text (default) or json.
  -h, --help            Show this help.

Exit codes:
  0  the check was explained
  2  usage error: a bad flag, or no check has that id
`;

function usage(message: string): CliError {
  return new CliError(
    EXIT.usage,
    `${message}\nRun agentrail explain --help for its options.`,
  );
}

/** Up to three check ids that share the most words with `id`. */
function similarIds(id: string): string[] {
  const words = new Set(id.toLowerCase().split(/[^a-z0-9]+/u));
  return [...catalogById.keys()]
    .map((known) => ({
      known,
      shared: known.split('-').filter((word) => words.has(word)).length,
    }))
    .filter(({ shared }) => shared > 0)
    .sort((a, b) => b.shared - a.shared)
    .slice(0, 3)
    .map(({ known }) => known);
}

function explanationOf(entry: CatalogEntry) {
  return {
    id: entry.id,
    name: entry.name,
    layer: entry.layer,
    layerWeight: LAYER_WEIGHTS[entry.layer],
    status: entry.label ?? 'scored',
    points: entry.points,
    bonus: entry.bonus,
    summary: entry.whatWeChecked,
    fixes: templatesFor(entry.id).map(
      ({ steps, caveat, reference, verification }) => ({
        steps,
        caveat,
        reference,
        verification,
      }),
    ),
  };
}

function renderText(check: ReturnType<typeof explanationOf>): string {
  const lines = [
    `${check.name} (${check.id})`,
    '',
    `Layer   ${check.layer} (weight ${String(check.layerWeight)} of 100)`,
    `Status  ${check.status}${check.status === 'scored' ? '' : ' (run and shown, never scored)'}`,
    `Points  ${String(check.points)}${check.bonus ? ' (bonus)' : ''}`,
    '',
    check.summary,
  ];
  if (check.fixes.length === 0)
    lines.push('', 'No fix steps are written for this check yet.');
  for (const fix of check.fixes)
    lines.push(
      '',
      'How to fix',
      fix.steps,
      '',
      `Note       ${fix.caveat}`,
      `Reference  ${fix.reference}`,
      '',
      'Verify (first set the $VARIABLE in the command to your own value)',
      fix.verification,
    );
  return `${lines.join('\n')}\n`;
}

function explain(io: ExplainIo, argv: readonly string[]): void {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      strict: true,
      options: {
        format: { type: 'string', default: 'text' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (error) {
    if (isParseArgsError(error)) throw usage(error.message);
    throw error;
  }
  const { values, positionals } = parsed;
  if (values.help === true) {
    io.stdout.write(EXPLAIN_HELP);
    return;
  }
  const [id, ...extra] = positionals;
  if (id === undefined || extra.length > 0)
    throw usage('Name one check to explain: agentrail explain <check-id>.');
  if (values.format !== 'text' && values.format !== 'json')
    throw usage(`--format is one of text, json, not "${values.format}".`);
  const entry = catalogById.get(id);
  if (entry === undefined) {
    const similar = similarIds(id);
    throw usage(
      `No check has the id "${id}".${similar.length === 0 ? '' : ` Similar ids: ${similar.join(', ')}.`}`,
    );
  }
  const check = explanationOf(entry);
  io.stdout.write(
    values.format === 'json'
      ? `${JSON.stringify(check, null, 2)}\n`
      : renderText(check),
  );
}

export function runExplain(io: ExplainIo, argv: readonly string[]): ExitCode {
  try {
    explain(io, argv);
    return EXIT.ok;
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    io.stderr.write(`${error.message}\n`);
    return error.exitCode;
  }
}
