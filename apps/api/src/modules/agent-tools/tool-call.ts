import type { OrganizationAccessContext } from '../../access/access-context-service.js';
import {
  ApplicationError,
  translateDatabaseError,
} from '../../errors/index.js';
import type { AgentTool } from './definition.js';
import {
  UNTRUSTED_NOTICE,
  type ToolHandler,
  type ToolOutcome,
} from './tool-kit.js';

/** Collapses whitespace and control characters so a tool summary stays one line. */
function singleLine(text: string): string {
  return text.replace(/[\s\p{Cc}]+/gu, ' ').trim();
}

/**
 * One tool call, shared by the MCP server and Ask Agentrail. A refusal the
 * caller can act on is the tool's answer, in its own words -- a database
 * conflict too, translated as the REST error handler translates it; anything
 * else is a failure and throws, for the caller to report once. For tools
 * declared `third_party`, the summary is collapsed to a single line and the
 * notice is appended so both MCP and Ask Agentrail receive it while keeping
 * the `summary + '\n\n' + JSON` framing intact.
 */
export async function runTool(
  tool: Pick<AgentTool, 'content' | 'contentNotice'>,
  handler: ToolHandler,
  context: OrganizationAccessContext,
  args: Record<string, unknown>,
): Promise<ToolOutcome> {
  try {
    const outcome = await handler(context, args);
    if (outcome.kind === 'result' && tool.content === 'third_party') {
      const notice = tool.contentNotice ?? UNTRUSTED_NOTICE;
      return {
        ...outcome,
        summary: `${singleLine(outcome.summary)} ${notice}`,
      };
    }
    return outcome;
  } catch (error) {
    const refusal = translateDatabaseError(error);
    if (refusal instanceof ApplicationError && refusal.statusCode < 500) {
      return { kind: 'error', message: refusal.message };
    }
    throw error;
  }
}

/** What a model reads of an outcome: a refusal's message, or the summary and the data. */
export function outcomeText(outcome: ToolOutcome): string {
  return outcome.kind === 'error'
    ? outcome.message
    : `${outcome.summary}\n\n${JSON.stringify(outcome.data)}`;
}
