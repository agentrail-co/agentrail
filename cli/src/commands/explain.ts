// `agentrail explain <check-id>`: look a check up in the Agent Readiness
// catalog this CLI ships with. Offline by construction: it imports only the
// catalog and its fix templates, never the session, telemetry, update-check
// or sign-in code, and makes no network requests.
import { parseArgs } from 'node:util';

import {
  LAYER_WEIGHTS,
  catalogById,
  checkCatalog,
  templatesFor,
  type CatalogEntry,
} from '@agentrail/agent-readiness';

import { CliError, EXIT, type ExitCode } from '../errors.js';

export interface ExplainStream {
  write(text: string): void;
}

export interface ExplainIo {
  readonly stdout: ExplainStream;
  readonly stderr: ExplainStream;
}

export const EXPLAIN_HELP = `Usage: agentrail explain <check-id> [options]

Explain one Agent Readiness check from the catalog built into this CLI:
its name, layer, whether it is scored or emerging, its points, what it
looks for, and how to fix it. Works offline; no sign-in needed.

Options:
  --format <format>     text (default) or json.
  --json                Same as --format json.
  -h, --help            Show this help.

Example: agentrail explain llms-txt-exists
`;

const FORMATS = ['text', 'json'] as const;
type Format = (typeof FORMATS)[number];

function usage(message: string): CliError {
  return new CliError(
    EXIT.usage,
    `${message}\nRun agentrail explain --help for its options.`,
  );
}

function isParseArgsError(error: unknown): error is TypeError {
  if (!(error instanceof TypeError)) return false;
  const { code } = error as TypeError & { code?: unknown };
  return typeof code === 'string' && code.startsWith('ERR_PARSE_ARGS_');
}

/** Catalog ids a mistyped id might have meant, closest first. */
function suggestions(id: string): string[] {
  const wanted = id.toLowerCase();
  return checkCatalog
    .map((entry) => entry.id)
    .filter(
      (candidate) =>
        candidate.includes(wanted) ||
        wanted.includes(candidate) ||
        candidate.startsWith(wanted.slice(0, 4)),
    )
    .slice(0, 5);
}

export interface Explanation {
  readonly id: string;
  readonly name: string;
  readonly layer: CatalogEntry['layer'];
  readonly layerWeight: number;
  readonly status: 'scored' | 'emerging' | 'beta';
  readonly tier: CatalogEntry['tier'];
  readonly points: number;
  readonly bonus: boolean;
  readonly version: string;
  readonly runsOn: readonly string[];
  readonly summary: string;
  readonly fix: readonly {
    readonly steps: string;
    readonly reference: string;
    readonly caveat: string;
    readonly verification: string;
  }[];
}

export function explainCheck(entry: CatalogEntry): Explanation {
  return {
    id: entry.id,
    name: entry.name,
    layer: entry.layer,
    layerWeight: LAYER_WEIGHTS[entry.layer],
    status: entry.label ?? 'scored',
    tier: entry.tier,
    points: entry.points,
    bonus: entry.bonus,
    version: entry.version,
    runsOn: entry.runsOn,
    summary: entry.whatWeChecked,
    fix: templatesFor(entry.id).map((template) => ({
      steps: template.steps,
      reference: template.reference,
      caveat: template.caveat,
      verification: template.verification,
    })),
  };
}

function renderText(explanation: Explanation): string {
  const lines = [
    `${explanation.id} — ${explanation.name}`,
    '',
    `Layer    ${explanation.layer} (weight ${String(explanation.layerWeight)} of 100)`,
    `Status   ${explanation.status}${explanation.status === 'scored' ? '' : ' (run and shown, never scored)'} · ${explanation.tier}`,
    `Points   ${String(explanation.points)}${explanation.bonus ? ' (bonus)' : ''}`,
    `Runs on  ${explanation.runsOn.join(', ')}`,
    `Version  ${explanation.version}`,
    '',
    explanation.summary,
  ];
  for (const fix of explanation.fix) {
    lines.push(
      '',
      'How to fix it:',
      fix.steps,
      '',
      `Reference: ${fix.reference}`,
      `Caveat: ${fix.caveat}`,
      `Verify: ${fix.verification}`,
    );
  }
  lines.push('');
  return lines.join('\n');
}

export function runExplain(io: ExplainIo, argv: readonly string[]): ExitCode {
  try {
    let parsed;
    try {
      parsed = parseArgs({
        args: [...argv],
        allowPositionals: true,
        strict: true,
        options: {
          format: { type: 'string' },
          json: { type: 'boolean' },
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
      return EXIT.ok;
    }
    if (positionals.length !== 1 || positionals[0] === undefined)
      throw usage(
        positionals.length === 0
          ? 'Name the check to explain: agentrail explain <check-id> (for example llms-txt-exists).'
          : `Explain one check at a time; got ${String(positionals.length)}.`,
      );
    const format = values.json === true ? 'json' : (values.format ?? 'text');
    if (!(FORMATS as readonly string[]).includes(format))
      throw usage(`--format is one of ${FORMATS.join(', ')}, not "${format}".`);
    const entry = catalogById.get(positionals[0]);
    if (entry === undefined) {
      const near = suggestions(positionals[0]);
      throw usage(
        `No check "${positionals[0]}" in the catalog.${near.length === 0 ? '' : ` Did you mean ${near.join(', ')}?`}`,
      );
    }
    const explanation = explainCheck(entry);
    io.stdout.write(
      (format as Format) === 'json'
        ? `${JSON.stringify(explanation, null, 2)}\n`
        : renderText(explanation),
    );
    return EXIT.ok;
  } catch (error) {
    if (error instanceof CliError) {
      io.stderr.write(`${error.message}\n`);
      return error.exitCode;
    }
    throw error;
  }
}
