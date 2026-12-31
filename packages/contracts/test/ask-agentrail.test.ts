import { describe, expect, it } from 'vitest';

import {
  conversationQuestionRequestSchema,
  PAGE_CONTEXT_MAX_CHARACTERS,
  questionPayloadSchema,
} from '../src/ask-agentrail.js';

const page = {
  label: 'Executions',
  path: '/executions/01a2b5cd-18fe-742f-862e-be69285c0760',
  from: '2026-12-01',
  to: '2026-12-31',
  record: {
    kind: 'run',
    id: '01a2b5cd-18fe-742f-862e-be69285c0760',
    name: 'Example agent',
  },
};
const long = 'x'.repeat(PAGE_CONTEXT_MAX_CHARACTERS + 1);
const tooLong = [
  ['label', { ...page, label: long }],
  ['path', { ...page, path: long }],
  ['from', { ...page, from: long }],
  ['to', { ...page, to: long }],
  ['record name', { ...page, record: { ...page.record, name: long } }],
] as const;

function accepted(pageContext: unknown): boolean {
  return conversationQuestionRequestSchema.safeParse({
    text: 'Why did the last run fail?',
    pageContext,
    timeZone: 'UTC',
  }).success;
}

describe('the page context of a question', () => {
  // Fails if someone adds a part without a limit: the model reads the page
  // context, so it would carry what the question's own limit refuses.
  it.each(tooLong)('is refused when its %s is too long', (_part, context) => {
    expect(accepted(page)).toBe(true);
    expect(accepted(context)).toBe(false);
  });

  // Fails if someone puts the limits on the saved shape: a conversation
  // saved before them would stop opening.
  it('is still read from a question saved without limits', () => {
    expect(
      questionPayloadSchema.safeParse({
        text: 'Why did the last run fail?',
        pageContext: { ...page, label: long },
      }).success,
    ).toBe(true);
  });
});
