import type { DatabaseRuntime } from '@agentrail/db';
import {
  JOURNEY_ATTRIBUTION_HEADER,
  journeyInspectionSchema,
} from '@agentrail/contracts';
import {
  serializerCompiler,
  validatorCompiler,
} from '@fastify/type-provider-zod';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';

import { journeysRoutes } from '../../src/modules/journey-linking/journeys-routes.js';
import { createJourneysService } from '../../src/modules/journey-linking/journeys-service.js';
import { linkedJourneyDetailSchema } from '../../src/modules/journey-linking/output.js';
import { createJourneyReadStore } from '../../src/modules/journey-linking/read-store.js';
import { withApiDatabaseTestFixture } from '../support/database.js';
import {
  edgeEvent,
  guessingEngine,
  MINUTE,
  NOW,
  workspace,
} from '../support/journey-linking-workspace.js';
import { memberContextFor } from '../support/simulation-judging-builders.js';

// Exercise the default journey linker through the database-backed job.

/** The workspace's journeys with their members, in id order. */
async function journeysOf(
  runtime: DatabaseRuntime,
  scope: { readonly orgId: string; readonly workspaceId: string },
) {
  const journeys = await runtime.db
    .selectFrom('linked_journeys')
    .select(['id', 'events', 'proven', 'inferred', 'actor_harness', 'detail'])
    .where('org_id', '=', scope.orgId)
    .where('workspace_id', '=', scope.workspaceId)
    .orderBy('id')
    .execute();
  const members = await runtime.db
    .selectFrom('linked_journey_members')
    .select(['event_id', 'journey_id', 'state'])
    .where('org_id', '=', scope.orgId)
    .where('workspace_id', '=', scope.workspaceId)
    .orderBy('event_id')
    .execute();
  return { journeys, members };
}

describe('the linking job on Core’s journey linker', () => {
  // Fails if someone links Core's journeys on anything but explicit keys
  // (here the address and User-Agent every step shares), stores an inferred
  // link or a behaviour read, or stops writing members with their journeys.
  it('joins a session’s steps into one proven journey, and never steps that share only an address and a User-Agent', async () => {
    await withApiDatabaseTestFixture(async ({ runtime }) => {
      const clock = { now: NOW };
      const { scope, send, linking } = await workspace(runtime, 'a', clock);
      const at = NOW.getTime() - 5 * MINUTE;
      await send([
        edgeEvent('a-1', at, 'session-a'),
        edgeEvent('a-2', at + 1_000, 'session-a'),
        edgeEvent('b-1', at + 2_000, 'session-b'),
      ]);

      const outcome = await linking.link(scope);

      expect(outcome).toMatchObject({ kind: 'linked', journeys: 2 });
      const { journeys, members } = await journeysOf(runtime, scope);
      expect(
        journeys.map(({ id, events, proven, inferred, actor_harness }) => ({
          id,
          events,
          proven,
          inferred,
          actor_harness,
        })),
      ).toEqual([
        {
          id: 'journey:a-1',
          events: 2,
          proven: 2,
          inferred: 0,
          actor_harness: null,
        },
        {
          id: 'journey:b-1',
          events: 1,
          proven: 1,
          inferred: 0,
          actor_harness: null,
        },
      ]);
      expect(members).toEqual([
        { event_id: 'a-1', journey_id: 'journey:a-1', state: 'proven' },
        { event_id: 'a-2', journey_id: 'journey:a-1', state: 'proven' },
        { event_id: 'b-1', journey_id: 'journey:b-1', state: 'proven' },
      ]);
      const detail = linkedJourneyDetailSchema.parse(journeys[0]?.detail);
      expect(detail.links.map((link) => [link.rule, link.status])).toEqual([
        ['session', 'active'],
      ]);
      const run = await runtime.db
        .selectFrom('journey_linking_runs')
        .select(['model', 'inference'])
        .where('workspace_id', '=', scope.workspaceId)
        .executeTakeFirstOrThrow();
      expect(run).toEqual({ model: null, inference: null });
    });
  });

  // Fails if someone stops reopening a stored journey by the keys a late
  // step shares with it (the step would start a journey of its own), or
  // links a pending call twice.
  it('reopens the stored journey a late step shares a session with, and links nothing again once nothing is pending', async () => {
    await withApiDatabaseTestFixture(async ({ runtime }) => {
      const clock = { now: NOW };
      const { scope, send, linking } = await workspace(runtime, 'late', clock);
      const at = NOW.getTime() - 5 * MINUTE;
      await send([edgeEvent('first', at, 'session-late')]);
      expect(await linking.link(scope)).toMatchObject({ kind: 'linked' });

      clock.now = new Date(NOW.getTime() + 2 * MINUTE);
      await send([edgeEvent('second', at + 3 * MINUTE, 'session-late')]);
      const reopened = await linking.link(scope);

      expect(reopened).toMatchObject({
        kind: 'linked',
        journeys: 1,
        newEvents: 1,
        events: 2,
      });
      const { journeys, members } = await journeysOf(runtime, scope);
      expect(journeys.map(({ id, events }) => ({ id, events }))).toEqual([
        { id: 'journey:first', events: 2 },
      ]);
      expect(members.map((member) => member.journey_id)).toEqual([
        'journey:first',
        'journey:first',
      ]);
      expect(await linking.link(scope)).toEqual({ kind: 'up-to-date' });
      expect((await journeysOf(runtime, scope)).journeys).toHaveLength(1);
    });
  });

  // Fails if someone lets a run read or reopen another workspace's journeys
  // by a key they share: two tenants' sessions may carry the same id.
  it('keeps two workspaces’ journeys apart when their steps carry the same session id', async () => {
    await withApiDatabaseTestFixture(
      async ({ runtime }) => {
        const clock = { now: NOW };
        const one = await workspace(runtime, 'one', clock);
        const two = await workspace(runtime, 'two', clock);
        const at = NOW.getTime() - 5 * MINUTE;
        await one.send([edgeEvent('one-1', at, 'shared-session')]);
        await two.send([edgeEvent('two-1', at + 1_000, 'shared-session')]);
        await one.linking.link(one.scope);
        await two.linking.link(two.scope);

        clock.now = new Date(NOW.getTime() + MINUTE);
        await two.send([edgeEvent('two-2', at + 2_000, 'shared-session')]);
        await two.linking.link(two.scope);

        const first = await journeysOf(runtime, one.scope);
        const second = await journeysOf(runtime, two.scope);
        expect(first.members.map((member) => member.event_id)).toEqual([
          'one-1',
        ]);
        expect(
          second.members.map((member) => [member.event_id, member.journey_id]),
        ).toEqual([
          ['two-1', 'journey:two-1'],
          ['two-2', 'journey:two-1'],
        ]);
      },
      { maxConnections: 2 },
    );
  });

  // Fails if someone stops reading a guessed journey's stored detail and
  // events for its page, sends the page's new field to a reader that did not
  // ask (an older web app parses strictly and would refuse the journey), or
  // reads the whole journey for that reader, or one of proven steps alone.
  it('names the agent a guess brought into a journey, to a reader that asks', async () => {
    await withApiDatabaseTestFixture(async ({ runtime }) => {
      const { graph, scope, send, linking } = await workspace(
        runtime,
        'guessed',
        { now: NOW },
        guessingEngine(),
      );
      const at = NOW.getTime() - 5 * MINUTE;
      const [claude, codex] = ['claude-code/2.0.0', 'codex-mcp-client/0.166.0'];
      await send([
        edgeEvent('a-1', at, 'session-a', claude),
        edgeEvent('b-1', at + 1_000, 'session-b', codex),
        edgeEvent('b-2', at + 2_000, 'session-b', 'Mozilla/5.0'),
        edgeEvent('c-1', at + 3_000, 'session-c', codex),
        edgeEvent('c-2', at + 4_000, 'session-c', codex),
      ]);
      await linking.link(scope);

      const store = createJourneyReadStore({ database: runtime.db });
      const readWhole: string[] = [];
      const app = Fastify();
      app.setValidatorCompiler(validatorCompiler);
      app.setSerializerCompiler(serializerCompiler);
      app.decorate('requireOrganizationMember', (request) => {
        request.organizationContext = memberContextFor(graph);
        return Promise.resolve();
      });
      await app.register(journeysRoutes, {
        journeys: createJourneysService({
          database: runtime.db,
          readStore: {
            ...store,
            findJourneyDetail: (executor, within, journeyId) => {
              readWhole.push(journeyId);
              return store.findJourneyDetail(executor, within, journeyId);
            },
          },
        }),
      });
      const read = async (
        headers: Record<string, string>,
        journeyId = 'journey:a-1',
      ) => {
        const response = await app.inject({
          url: `/v1/workspaces/${scope.workspaceId}/journeys/${journeyId}/inspection`,
          headers,
        });
        return journeyInspectionSchema.parse(response.json());
      };
      try {
        const asked = await read({ [JOURNEY_ATTRIBUTION_HEADER]: 'true' });
        expect(asked.journey).toMatchObject({
          actor: { name: 'Claude Code' },
          steps: 3,
          verified: 1,
          inferred: 2,
        });
        expect(asked.attribution).toEqual({
          steps: 1,
          otherAgents: [{ name: 'Codex', basis: 'declared', steps: 2 }],
          signedIn: null,
        });
        expect(await read({})).not.toHaveProperty('attribution');
        const whole = await read(
          { [JOURNEY_ATTRIBUTION_HEADER]: 'true' },
          'journey:c-1',
        );
        expect(whole.attribution).toEqual({
          steps: 2,
          otherAgents: [],
          signedIn: null,
        });
        expect(readWhole).toEqual(['journey:a-1']);
      } finally {
        await app.close();
      }
    });
  });
});
