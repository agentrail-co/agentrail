import type { Inngest } from 'inngest';

import { withDatabaseErrorTranslation } from '../../../errors/database-error.js';
import {
  JOURNEY_EVENTS_ARRIVED,
  JOURNEY_LINKING_RECHECK,
  journeyLinkingRecheckSchema,
  type JourneyEventsArrived,
  type JourneyLinkingService,
} from '../../../modules/journey-linking/index.js';
import { EventContractError } from '../../event-contract-error.js';

/**
 * Asked for as a linking run ends: wakes the workspace again when a call is
 * still waiting, one whose own wake was skipped while that run was live. It
 * never links, so the call gets the whole collection window, and it takes
 * neither linking key, so it holds no workspace up. While another arrival
 * run is live its wake is skipped: that run reads the call, or asks for a
 * re-check of its own as it ends.
 *
 * It asks what a run would find (`hasCallsToLink`). Were it to say a call
 * waits where a run finds none, the two would wake each other for ever.
 */
export function createJourneyLinkingRecheckFunction(
  inngest: Inngest,
  linking: Pick<JourneyLinkingService, 'hasCallsToLink'>,
) {
  return inngest.createFunction(
    {
      id: 'journey-linking-recheck',
      retries: 4,
      triggers: [{ event: JOURNEY_LINKING_RECHECK }],
    },
    async ({ event, step }) => {
      const parsed = journeyLinkingRecheckSchema.safeParse(event.data);
      if (!parsed.success)
        throw new EventContractError(
          'A journey linking re-check was asked for with a malformed event',
          { cause: parsed.error },
        );
      const { orgId, workspaceId } = parsed.data;
      const waiting = await step.run('find-calls-to-link', () =>
        withDatabaseErrorTranslation(() =>
          linking.hasCallsToLink({ orgId, workspaceId }),
        ),
      );
      if (waiting) {
        const data: JourneyEventsArrived = {
          schemaVersion: 1,
          orgId,
          workspaceId,
        };
        await step.sendEvent('ask-for-links', {
          name: JOURNEY_EVENTS_ARRIVED,
          data,
        });
      }
      return { waiting };
    },
  );
}
