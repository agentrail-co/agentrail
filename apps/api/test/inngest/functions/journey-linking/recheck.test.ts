import { InngestTestEngine } from '@inngest/test';
import { describe, expect, it } from 'vitest';

import { createJourneyLinkingRecheckFunction } from '../../../../src/inngest/functions/journey-linking/recheck.js';
import type { WorkspaceScope } from '../../../../src/modules/journey-linking/index.js';
import { alertsClient } from '../../../support/alerts-inngest.js';

const SCOPE: WorkspaceScope = {
  orgId: '019a0000-0000-7000-8000-0000000000a1',
  workspaceId: '019a0000-0000-7000-8000-0000000000b1',
};

/** The re-check run once, with what it asked and what it sent. */
async function recheck(waiting: boolean) {
  const { client, sent } = alertsClient();
  const asked: WorkspaceScope[] = [];
  const fn = createJourneyLinkingRecheckFunction(client, {
    hasCallsToLink: (scope) => {
      asked.push(scope);
      return Promise.resolve(waiting);
    },
  });
  const { error } = await new InngestTestEngine({ function: fn }).execute({
    events: [
      {
        name: 'journey-linking/recheck.requested',
        data: { schemaVersion: 1, ...SCOPE },
      },
    ],
  });
  expect(error).toBeUndefined();
  return { fn, asked, sent };
}

describe('the re-check after a linking run', () => {
  // Fails if someone has the re-check start a continuation, which links at
  // once and splits the collection window, or loses the workspace it is for.
  it('sends one ordinary arrival wake for a workspace with a call waiting', async () => {
    const { asked, sent } = await recheck(true);

    expect(asked).toEqual([SCOPE]);
    expect(sent).toMatchObject([
      {
        name: 'journey-linking/events.arrived',
        data: { schemaVersion: 1, ...SCOPE },
      },
    ]);
  });

  // Fails if someone wakes the workspace whatever the answer: each wake's run
  // asks for a re-check, so a quiet workspace would run for ever.
  it('sends nothing when no call is waiting', async () => {
    expect((await recheck(false)).sent).toEqual([]);
  });

  // Fails if someone gives it the linking keys, as its neighbours have: it
  // would queue behind five-minute links and hold a slot they need.
  it('takes no linking slot', async () => {
    expect((await recheck(false)).fn.opts.concurrency).toBeUndefined();
  });
});
