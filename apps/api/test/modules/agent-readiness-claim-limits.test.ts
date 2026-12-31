import { AGENT_READINESS_READ_LIMITS_HEADER } from '@agentrail/contracts';
import {
  mintReadinessWorkerStamp,
  SIMULATION_RUNNER_STAMP_HEADER,
} from '@agentrail/simulation-tokens';
import {
  serializerCompiler,
  validatorCompiler,
} from '@fastify/type-provider-zod';
import Fastify from 'fastify';
import { expect, it } from 'vitest';

import type { ReadinessExecutionService } from '../../src/modules/agent-readiness/execution-service.js';
import { readinessInternalRoutes } from '../../src/modules/agent-readiness/internal-routes.js';

it('tells a claim whether its worker reads limits, by the header that worker sends', async () => {
  // Fails if someone stops reading the header (no public scan is bounded), or
  // takes every worker for one that reads limits: one deployed before them
  // refuses the claim, and its scans are left running with no worker.
  const workerSecret = 'a-readiness-worker-secret-of-some-length';
  const asked: unknown[] = [];
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  await app.register(readinessInternalRoutes, {
    workerSecret,
    execution: {
      claim: (_input, worker) => {
        asked.push(worker);
        return Promise.resolve([]);
      },
    } as Partial<ReadinessExecutionService> as ReadinessExecutionService,
  });
  for (const headers of [{ [AGENT_READINESS_READ_LIMITS_HEADER]: '1' }, {}])
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/internal/agent-readiness/claim',
          headers: {
            ...headers,
            [SIMULATION_RUNNER_STAMP_HEADER]: mintReadinessWorkerStamp({
              secret: workerSecret,
              workerId: 'worker-a',
              issuedAt: new Date(),
            }),
          },
          payload: { workerId: 'worker-a', capacity: 1 },
        })
      ).statusCode,
    ).toBe(200);
  expect(asked).toEqual([{ readsLimits: true }, { readsLimits: false }]);
  await app.close();
});
