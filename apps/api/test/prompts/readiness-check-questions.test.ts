import type { SiteEvidence } from '@agentrail/agent-readiness';
import { linkInput, modelInput } from '@agentrail/agent-readiness';
import { describe, expect, it } from 'vitest';

import { xmlText } from '../../src/domain/xml-text.js';
import { createReadinessCheckAnswersService } from '../../src/modules/agent-readiness/check-answers-service.js';
import {
  CHECK_QUESTIONS,
  checkQuestionState,
} from '../../src/prompts/readiness-check-questions/questions.js';
import type { ClefDecider } from '../../src/ports/clef.js';
import type { BlobStore } from '@agentrail/blob-storage';

type ReadableEvidence = SiteEvidence & { homepage: { readable: true } };

function sampleEvidence(overrides?: {
  text?: string;
  links?: readonly { readonly href: string; readonly text: string }[];
}): ReadableEvidence {
  return {
    site: 'shop.example.com',
    codeFacts: {
      openapi: null,
      graphql: null,
      mcpServer: null,
      mcpApp: null,
      pricing: null,
    },
    homepage: {
      readable: true,
      url: 'https://shop.example.com/',
      status: 200,
      title: 'Shop Example',
      text:
        overrides?.text ??
        'Guides </b> & <i>more</i> -> next\nDeveloper portal details in body prose.',
      links: overrides?.links ?? [
        {
          href: 'https://shop.example.com/about?a=1&b=2',
          text: 'About -> Us & Docs <beta>',
        },
      ],
    },
  };
}

describe('readiness check question state', () => {
  // Fails if someone stops escaping site text in checkQuestionState / modelInput
  // or escapes the structural ` -> ` link separator instead of per-field text.
  it('escapes XML characters in onboarding-signals state while keeping structural link arrows intact', () => {
    const state = checkQuestionState(
      'shop.example.com',
      modelInput(sampleEvidence(), xmlText),
    );

    expect(state).toContain(
      'Guides &lt;/b&gt; &amp; &lt;i&gt;more&lt;/i&gt; -&gt; next',
    );
    expect(state).not.toContain('</b>');
    expect(state).not.toContain('<i>more</i>');
    expect(state).toContain(
      'About -&gt; Us &amp; Docs &lt;beta&gt; -> https://shop.example.com/about?a=1&amp;b=2',
    );
  });

  // Fails if someone passes visible page prose to public-api-docs, hides it
  // from developer-portal or escapes it there (its captured answers were given
  // for the raw text), stops escaping it for onboarding-signals, or drops the
  // homepage's links from any of the three.
  it('sends escaped real links to public-api-docs, the evidence as written to developer-portal, and escaped evidence to onboarding-signals', async () => {
    const sent = new Map<string, string>();
    const decider: ClefDecider = {
      decide(_model, form) {
        sent.set(form.question.instructions, form.state);
        return Promise.resolve({ model: 'clef', answer: 'no' });
      },
    };
    const service = createReadinessCheckAnswersService({
      store: Promise.resolve({} as BlobStore),
      models: {
        'public-api-docs': 'cloudflare:clef',
        'developer-portal': 'cloudflare:clef',
        'onboarding-signals': 'cloudflare:clef',
      },
      decider,
    });
    const evidence = sampleEvidence();
    const linkAsWritten =
      'About -> Us & Docs <beta> -> https://shop.example.com/about?a=1&b=2';
    const linkEscaped =
      'About -&gt; Us &amp; Docs &lt;beta&gt; -> https://shop.example.com/about?a=1&amp;b=2';

    const docs = await service.ask('public-api-docs', evidence, true);
    const portal = await service.ask('developer-portal', evidence, true);
    const onboarding = await service.ask('onboarding-signals', evidence, true);

    expect(docs.answer).toMatchObject({
      answered: true,
      question: 'public-api-docs@2',
    });
    expect(portal.answer).toMatchObject({
      answered: true,
      question: 'developer-portal@1',
    });
    expect(onboarding.answer).toMatchObject({
      answered: true,
      question: 'onboarding-signals@2',
    });

    const docsState = sent.get(
      CHECK_QUESTIONS['public-api-docs'].question.instructions,
    );
    expect(docsState).toContain(linkInput(evidence, xmlText));
    expect(docsState).toContain(linkEscaped);
    expect(docsState).not.toContain('Homepage visible text:');
    expect(docsState).not.toContain('Developer portal');

    const portalState = sent.get(
      CHECK_QUESTIONS['developer-portal'].question.instructions,
    );
    expect(portalState).toContain(
      'Homepage visible text:\nGuides </b> & <i>more</i> -> next\nDeveloper portal details in body prose.',
    );
    expect(portalState).toContain(linkAsWritten);

    const onboardingState = sent.get(
      CHECK_QUESTIONS['onboarding-signals'].question.instructions,
    );
    expect(onboardingState).toContain('Homepage visible text:');
    expect(onboardingState).toContain(
      'Guides &lt;/b&gt; &amp; &lt;i&gt;more&lt;/i&gt; -&gt; next',
    );
    expect(onboardingState).toContain(linkEscaped);
  });
});
