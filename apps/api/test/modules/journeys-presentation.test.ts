import type { JourneyStep } from '@agentrail/contracts';
import { NESTED_CALL, type LinkageEvent } from '@agentrail/capture-schema';
import { describe, expect, it } from 'vitest';
import { presentJourneySteps } from '../../src/modules/journey-linking/journeys-presentation.js';
import { stepsForReader } from '../../src/modules/journey-linking/journeys-reader.js';
import type { LinkedJourneyDetail } from '../../src/modules/journey-linking/output.js';
import {
  attributionOf,
  stepAgentReaderOf,
  type StepAgent,
} from '../../src/modules/journey-linking/summary.js';
import { baseEvent } from '../support/journey-paired-fixture.js';

function example() {
  const source = baseEvent;
  const secret = 'private-session-identifier';
  const events = ['a', 'b'].map((id, i) => ({
    ...source,
    id,
    start: 10_000 + i * 1000,
    observedAt: 20_000,
    resource: { serviceName: 'api', serviceInstanceId: 'instance' },
    registration: {
      id: 'private-registration',
      phase: i === 0 ? ('created' as const) : ('claim_completed' as const),
      claimedBy: null,
    },
  }));
  const detail: LinkedJourneyDetail = {
    journey: {
      id: 'j',
      anchor: { eventId: 'a', basis: 'earliest' },
      events: [
        { eventId: 'a', state: 'ambiguous', p: 0.4, via: null },
        { eventId: 'b', state: 'inferred', p: 0.6, via: secret },
      ],
      order: { layers: [['a', 'b']], edges: [] },
    },
    links: [
      {
        id: secret,
        from: 'a',
        to: 'b',
        rule: 'session',
        status: 'active',
        causal: false,
        identifier: secret,
        checks: [],
        p: null,
        evidence: null,
        lane: null,
        reason: null,
      },
      {
        id: 'outside',
        from: 'b',
        to: 'outside-event',
        rule: 'trace_link',
        status: 'directional',
        causal: true,
        identifier: 'private-span',
        checks: [],
        p: null,
        evidence: null,
        lane: null,
        reason: null,
      },
    ],
    ambiguities: [
      {
        eventId: 'a',
        candidates: ['accessible', 'inaccessible'],
        reason: 'private-reason',
      },
    ],
    clockOffsets: [
      {
        instance: 'instance',
        reference: 'clock',
        offsetMs: 10_000,
        basis: 'containment',
      },
    ],
  };
  const steps: JourneyStep[] = events.map((event, i) => ({
    eventId: event.id,
    at: new Date(i * 1000).toISOString(),
    durationMs: i === 0 ? 5000 : null,
    surface: event.surface,
    kind: event.kind,
    service: 'api',
    http: null,
    client: null,
    userAgent: null,
    evidence: i === 0 ? 'anchor' : 'inferred',
    joinedBy: i === 0 ? null : 'session',
    confidence: 0.6,
    driver: null,
  }));
  return {
    steps,
    detail,
    events,
    layers: new Map([
      ['a', 0],
      ['b', 0],
    ]),
    inJourney: new Set(['a', 'b']),
    runId: 'internal-run',
    accessibleJourneyIds: new Set(['accessible']),
  };
}

describe('customer journey inspection', () => {
  // Fails if anchor identity or the last proof overrides actual placement.
  it('preserves ambiguous anchors and inferred proof paths', () => {
    const inspected = presentJourneySteps(example());
    expect(inspected.items.map((step) => step.context.placement)).toEqual([
      'ambiguous',
      'inferred',
    ]);
    expect(inspected.items[1]?.context.viaLinkId).toBe(inspected.links[0]?.id);
    expect(
      inspected.items.map((step) => step.context.registration?.phase),
    ).toEqual(['created', 'claim_completed']);
  });

  // Fails if a raw internal link id, cross-journey endpoint, candidate or
  // registration identifier is spread into the customer projection, or if a
  // registration group stops being one group on the page.
  it('exposes only local links and scoped alternatives, with opaque references', () => {
    const inspected = presentJourneySteps(example());
    expect(inspected.links).toHaveLength(1);
    expect(inspected.ambiguities).toEqual([{ eventId: 'a', alternatives: 1 }]);
    expect(inspected.items[1]?.context.externalLinks).toBe(1);
    expect(JSON.stringify(inspected)).not.toMatch(
      /private-|outside-event|inaccessible|internal-run/,
    );
    const [first, second] = inspected.items.map(
      (step) => step.context.registration?.groupRef,
    );
    expect(first).toBeDefined();
    expect(second).toBe(first);
  });

  // Fails if someone shows a nested call's link as the model's inference, or
  // gives it the model estimate its `p` would read as: no model weighed it.
  it('names a nested call’s link apart, with no estimate', () => {
    expect(nestedCallPage().links[0]).toMatchObject({
      rule: 'nested_call',
      estimate: null,
    });
  });

  // Fails if someone sends `nested_call` to a reader that did not opt in: a
  // web build from before it refuses the whole page of steps.
  it('reads a nested call as inferred to a reader that did not opt in', () => {
    const reader = {
      diagnostics: true,
      mcp: true,
      cli: true,
      scriptedInput: true,
    };
    const page = { ...nestedCallPage(), representation: 'r', nextCursor: null };
    const older = stepsForReader(page, { ...reader, nestedCall: false });
    expect(older.links[0]?.rule).toBe('inferred');
    expect(older.items[1]?.joinedBy).toBe('inferred');
    const current = stepsForReader(page, { ...reader, nestedCall: true });
    expect(current.links[0]?.rule).toBe('nested_call');
    expect(current.items[1]?.joinedBy).toBe('nested_call');
  });
});

/** The example's second step placed by a nested call instead of a session. */
function nestedCallPage() {
  const input = example();
  const [placing, ...rest] = input.detail.links;
  if (placing === undefined) throw new Error('The example places b.');
  const nested = {
    ...placing,
    rule: 'inferred' as const,
    identifier: NESTED_CALL,
    p: 1,
    evidence: [{ name: 'open_requests', value: 1, contribution: 0 }],
  };
  return presentJourneySteps({
    ...input,
    steps: input.steps.map((step, i) =>
      i === 0 ? step : { ...step, joinedBy: 'nested_call' as const },
    ),
    detail: { ...input.detail, links: [nested, ...rest] },
  });
}

type StoredLink = LinkedJourneyDetail['links'][number];

const storedLink = (from: string, to: string) => ({
  id: `${from}>${to}`,
  from,
  to,
  causal: false,
  identifier: 'example',
  checks: [],
  reason: null,
  lane: null,
});
const proof = (
  from: string,
  to: string,
  status: StoredLink['status'] = 'active',
): StoredLink => ({
  ...storedLink(from, to),
  rule: 'session',
  status,
  p: null,
  evidence: null,
});
const guess = (from: string, to: string): StoredLink => ({
  ...storedLink(from, to),
  rule: 'inferred',
  status: 'active',
  p: 0.9,
  evidence: [],
});

/**
 * A Claude Code journey (`claude-1`, its anchor, and `claude-2`) a guess
 * joined a Codex session to (`codex-1`, which names itself, and `codex-2`,
 * which does not), and further guesses a step nothing names (`page`) and a
 * Codex step of its own (`codex-3`). The steps in `held` could also belong to
 * another journey; `actors` replaces what steps say of who took them.
 */
function guessedInto({
  signedInAt,
  held = [],
  gone,
  actors = {},
}: {
  signedInAt?: string;
  held?: readonly string[];
  /** An event the store no longer holds when a step's agent is read. */
  gone?: string;
  actors?: Readonly<Record<string, Partial<LinkageEvent['actor']>>>;
} = {}) {
  const agents = {
    'claude-1': 'claude-code/2.0.0',
    'claude-2': 'claude-code/2.0.0',
    'codex-1': 'codex-mcp-client/0.166.0',
    'codex-2': baseEvent.actor.userAgent,
    page: baseEvent.actor.userAgent,
    'codex-3': 'codex-mcp-client/0.166.0',
  };
  const events = Object.entries(agents).map(
    ([id, userAgent]): LinkageEvent => ({
      ...baseEvent,
      id,
      actor: { ...baseEvent.actor, userAgent, ...actors[id] },
      principal:
        id === signedInAt
          ? { kind: 'user', id: 'person', actingUserId: null, client: null }
          : null,
    }),
  );
  const via: Record<string, string> = {
    'claude-2': 'claude-1>claude-2',
    'codex-1': 'claude-2>codex-1',
    'codex-2': 'codex-1>codex-2',
    page: 'codex-2>page',
    'codex-3': 'page>codex-3',
  };
  const detail: LinkedJourneyDetail = {
    journey: {
      id: 'j',
      anchor: { eventId: 'claude-1', basis: 'earliest' },
      events: events.map(({ id }) => ({
        eventId: id,
        state: held.includes(id)
          ? 'ambiguous'
          : id.startsWith('claude')
            ? 'proven'
            : 'inferred',
        p: 1,
        via: via[id] ?? null,
      })),
      order: { layers: [events.map(({ id }) => id)], edges: [] },
    },
    links: [
      proof('claude-1', 'claude-2'),
      proof('claude-1', 'codex-2', 'downgraded'),
      guess('claude-2', 'codex-1'),
      proof('codex-1', 'codex-2'),
      guess('codex-2', 'page'),
      guess('page', 'codex-3'),
    ],
    ambiguities: [],
    clockOffsets: [],
  };
  const eventById = new Map(events.map((event) => [event.id, event]));
  return {
    ...attributionOf(detail, eventById, signedInAt !== undefined),
    /** Who took a step, on a journey whose row says this. */
    agentAt: (own: StepAgent, eventId: string) =>
      stepAgentReaderOf(
        detail,
        new Map([...eventById].filter(([id]) => id !== gone)),
        own,
      )(eventId),
  };
}

describe('who took the steps a journey’s own name does not cover', () => {
  // Fails if someone names a journey's groups from the whole journey, joins
  // two groups on a guess or a link that failed its bound (either would make
  // Codex's steps Claude Code's), counts the guessed page as Codex's, names
  // steps one by one (the Codex step that names nobody would go missing), or
  // lists one agent once for each of its groups.
  it('names a guessed agent once, with only the steps its own groups hold', () => {
    expect(guessedInto().otherAgents).toEqual([
      { name: 'Codex', basis: 'declared', steps: 3 },
    ]);
  });

  // Fails if someone names a group by its first step's word where its steps
  // name two harnesses, or passes on an empty name, which the page's schema
  // refuses: the whole journey would then fail to open.
  it.each([
    [
      'two harnesses in one group',
      { 'codex-2': { userAgent: 'claude-code/2.0.0' } },
      1,
    ],
    ['an MCP client with an empty name', { page: { client: '' } }, 3],
    [
      'a verified bot with an empty name',
      { page: { verifiedBot: { name: '', category: 'AI Assistant' } } },
      3,
    ],
  ])('names nobody for %s', (_, actors, steps) => {
    expect(guessedInto({ actors }).otherAgents).toEqual([
      { name: 'Codex', basis: 'declared', steps },
    ]);
  });

  // Fails if someone counts the steps the name covers by their `proven` state:
  // a held step reads ambiguous though a proof joins it to the anchor.
  it('counts a held step under the name a proof joins it to', () => {
    expect(guessedInto().steps).toBe(2);
    expect(guessedInto({ held: ['claude-1', 'claude-2'] }).steps).toBe(2);
  });

  // Fails if someone names a step from that step alone (the Codex step that
  // names nobody would be nobody's), or names the anchor's group from its own
  // steps, which lack what the engine read of its wire: the row says it.
  it('names who took a step by its group, and by the row in the anchor’s', () => {
    const row: StepAgent = {
      named: { name: 'Cursor', basis: 'observed' },
      model: 'example-model',
    };
    const { agentAt } = guessedInto({ held: ['claude-2'] });
    expect(agentAt(row, 'claude-2')).toEqual(row);
    expect(agentAt(row, 'codex-2')).toEqual({
      named: { name: 'Codex', basis: 'declared' },
      model: null,
    });
    expect(agentAt(row, 'page')).toEqual({ named: null, model: null });
  });

  // Fails if someone names a group from what is left of it, or throws where a
  // step of it is gone: the alerts pass would stop for the whole workspace.
  it('names nobody for a group that lost one of its events', () => {
    const { agentAt } = guessedInto({ gone: 'codex-2' });
    expect(agentAt({ named: null, model: null }, 'codex-1')).toEqual({
      named: null,
      model: null,
    });
  });

  // Fails if someone reads a sign-in from every step the journey holds: one
  // only a guessed step carries would read as proven.
  it('tells a sign-in on a proven step from one only a guess joined', () => {
    expect(guessedInto({ signedInAt: 'claude-2' }).signedIn).toBe('proven');
    expect(guessedInto({ signedInAt: 'page' }).signedIn).toBe('inferred');
  });
});
