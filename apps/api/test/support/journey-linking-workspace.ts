import type { DatabaseRuntime } from '@agentrail/db';
import type { IngestEvent, Link } from '@agentrail/capture-schema';

import { createJourneyLinkingEngine } from '../../src/adapters/journey-linking/journey-linker-engine.js';
import { pipelineModeCaptureRouting } from '../../src/adapters/raw-store/capture-routing.js';
import { createJourneyIngestService } from '../../src/modules/journey-ingest/ingest-service.js';
import { insertSource } from '../../src/modules/journey-ingest/repository.js';
import { storedSecret } from '../../src/modules/journey-ingest/service.js';
import { createJourneyLinkingService } from '../../src/modules/journey-linking/service.js';
import type { LinkingEngine } from '../../src/ports/linking-engine.js';
import { insertActiveOrganizationGraph } from './auth-tenancy-builders.js';

export const NOW = new Date('2026-09-22T12:00:00.000Z');
export const MINUTE = 60_000;
const COMPONENT = {
  name: '@agentrail/edge',
  version: '0.1.0',
  surfaces: ['edge'],
  hashKeyId: '0123456789abcdef',
} as const;

/** A workspace with one live edge source, its collector and its linking job. */
export async function workspace(
  runtime: DatabaseRuntime,
  name: string,
  clock: { now: Date },
  engine: LinkingEngine = createJourneyLinkingEngine(),
) {
  const graph = await insertActiveOrganizationGraph(runtime.db, {
    userExternalAuthId: `external-deterministic-${name}`,
    orgExternalAuthId: `external-deterministic-${name}-org`,
  });
  const scope = {
    orgId: graph.organization.id,
    workspaceId: graph.workspace.id,
  };
  const row = await insertSource(runtime.db, {
    ...scope,
    kind: 'edge',
    label: 'www edge',
    ...storedSecret('edge', `ajs_${name.padEnd(43, 'x')}`),
    createdBy: graph.user.id,
    now: clock.now,
  });
  const source = {
    ...scope,
    sourceId: row.id,
    kind: row.kind,
    payloadCapture: false,
  };
  const ingest = createJourneyIngestService({
    routing: pipelineModeCaptureRouting,
    observeAccepted: () => undefined,
    observeNotification: () => undefined,
    database: runtime.db,
    linkRequests: { eventsArrived: () => Promise.resolve() },
    reportFailure: (error) => {
      throw error;
    },
    now: () => clock.now,
  });
  const linking = createJourneyLinkingService({
    reportFailure: (error) => {
      throw error;
    },
    database: runtime.db,
    engine,
    now: () => clock.now,
  });
  const send = (events: readonly IngestEvent[]) =>
    ingest.ingest(
      source,
      {
        component: { ...COMPONENT, surfaces: [...COMPONENT.surfaces] },
        events: [...events],
      },
      0,
    );
  return { graph, scope, send, linking };
}

/**
 * One request our edge saw. Every one comes from the same address and, unless
 * the test says otherwise, the same User-Agent, so nothing but the session can
 * tell two journeys apart.
 */
export function edgeEvent(
  id: string,
  start: number,
  session: string,
  userAgent = 'Claude-User',
  http: Partial<NonNullable<IngestEvent['http']>> = {},
): IngestEvent {
  return {
    schemaVersion: 1,
    id,
    surface: 'edge',
    kind: 'http.request',
    start,
    end: start + 12.5,
    clock: 'edge',
    emittedBy: 'argus',
    resource: { serviceName: 'www', serviceInstanceId: null },
    span: null,
    session: { id: session, previousId: null },
    http: {
      method: 'GET',
      host: 'www.example.com',
      path: `/${id}`,
      status: 200,
      location: null,
      contentType: 'text/html',
      linksOut: [],
      requestBytes: null,
      responseBytes: null,
      tool: null,
      ...http,
    },
    actor: {
      egress: 'egress-hash-1',
      userAgent,
      client: null,
      clientVersion: null,
      protocol: null,
      accept: null,
      fetchMetadata: null,
      network: null,
      signature: null,
      verifiedBot: null,
      transport: null,
    },
    principal: null,
    registration: null,
    markers: { served: [], seen: [] },
    content: null,
    redactions: [],
  };
}

/** Core's engine, but for one guess: that its first two journeys are one. */
export function guessingEngine(): LinkingEngine {
  const engine = createJourneyLinkingEngine();
  return {
    ...engine,
    link: async (request) => {
      const outcome = await engine.link(request);
      if (outcome.kind !== 'linked') return outcome;
      const [first, second, ...rest] = outcome.linkage.journeys;
      if (first === undefined || second === undefined)
        throw new Error('The guess needs two journeys.');
      const guess: Link = {
        id: 'inferred:example',
        rule: 'inferred',
        from: first.anchor.eventId,
        to: second.anchor.eventId,
        causal: false,
        identifier: 'inferred',
        checks: [],
        status: 'active',
        reason: null,
        lane: null,
        p: 0.9,
        evidence: [],
      };
      const guessed = second.events.map((member) => ({
        ...member,
        state: 'inferred' as const,
        via: member.via ?? guess.id,
      }));
      return {
        ...outcome,
        linkage: {
          ...outcome.linkage,
          links: [...outcome.linkage.links, guess],
          journeys: [
            {
              ...first,
              events: [...first.events, ...guessed],
              order: {
                layers: [...first.order.layers, ...second.order.layers],
                edges: [...first.order.edges, ...second.order.edges],
              },
            },
            ...rest,
          ],
        },
        behaviours: outcome.behaviours.filter(
          (read) => read.journeyId !== second.id,
        ),
      };
    },
  };
}
