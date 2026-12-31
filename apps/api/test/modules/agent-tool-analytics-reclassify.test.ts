import { describe, expect, it } from 'vitest';

import type { StaleToolCallRow } from '../../src/modules/agent-tool-analytics/reclassify-repository.js';
import { planReclassification } from '../../src/modules/agent-tool-analytics/reclassify-service.js';

function staleCliRow(
  overrides: Partial<StaleToolCallRow> = {},
): StaleToolCallRow {
  return {
    org_id: '00000000-0000-4000-8000-000000000001',
    workspace_id: '00000000-0000-4000-8000-000000000002',
    event_id: 'otel:trace-1:span-1',
    surface: 'cli',
    client_name: 'acme-cli',
    user_agent: 'node-fetch/3.3.2',
    session_id: null,
    harness: 'claude-code',
    ...overrides,
  };
}

describe('agent-tool-calls reclassification plan', () => {
  // Fails if reclassify recognizes SDK-reported CLI rows only by a `cli:`
  // session prefix: a customer CLI that also carried an MCP session (`mcp:`)
  // with an unlisted user agent would be deleted along with its payload.
  it('keeps SDK CLI rows carrying an mcp: session and preserves their harness', () => {
    const mcpCli = staleCliRow({
      event_id: 'otel:trace-1:cli-over-mcp',
      session_id: `mcp:${'d'.repeat(32)}:20760`,
      harness: 'claude-code',
    });
    const cliSdk = staleCliRow({
      event_id: 'otel:trace-1:cli-session',
      session_id: `cli:${'e'.repeat(32)}:20760`,
      harness: 'codex',
    });
    const staleUnlisted = staleCliRow({
      event_id: 'otel:trace-1:removed-ua-cli',
      session_id: null,
      harness: null,
    });

    const plan = planReclassification([mcpCli, cliSdk, staleUnlisted]);

    expect(plan.gone).toEqual([staleUnlisted]);
    expect(plan.updates).toEqual([
      {
        org_id: mcpCli.org_id,
        workspace_id: mcpCli.workspace_id,
        event_id: mcpCli.event_id,
        clientClass: 'cli',
        harness: 'claude-code',
      },
      {
        org_id: cliSdk.org_id,
        workspace_id: cliSdk.workspace_id,
        event_id: cliSdk.event_id,
        clientClass: 'cli',
        harness: 'codex',
      },
    ]);
  });
});
