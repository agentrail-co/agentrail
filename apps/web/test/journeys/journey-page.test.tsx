// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { z } from 'zod';
import { journeyKeys } from '../../api/journeys/keys';
import {
  JOURNEY_ATTRIBUTION_HEADER,
  type JourneyInspection,
  type JourneyStepPage,
} from '@agentrail/contracts';
import { TooltipProvider } from '@agentrail/ui/components/tooltip';
import JourneyPage from '../../app/(product)/journeys/[journeyId]/page';
import { ApiError } from '../../api/errors';
import { TopBarActionsContext } from '../../components/layout/top-bar-actions';
import { apiCopy } from '../../copy/api';
import { journeysCopy } from '../../features/journeys/copy';
import { inspectionCopy } from '../../features/journeys/inspection-copy';
import { mapCopy } from '../../features/journeys/map-copy';
import {
  inspectionFixture,
  onePage,
} from '../../features/journeys/test/inspection';

vi.mock('@agentrail/web-auth', () => ({
  useSession: () => ({ user: { id: 'user' } }),
}));
vi.mock('../../lib/organization-context', () => ({
  useOrganization: () => ({
    organization: { id: 'org' },
    workspace: { id: 'workspace', normalizedDomain: 'acme.test' },
    role: 'member',
  }),
}));
vi.mock('../../lib/auth/use-api', () => ({ useApi: () => api }));
vi.mock('../../lib/auth/actions', () => ({ reauthenticate: vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => router,
  useSearchParams: () => new URLSearchParams(search),
}));

const requests: string[] = [];
// Where the page sent the reader: following it is what they get.
let landed: string | undefined;
const router = {
  replace: (href: string) => {
    landed = href;
  },
};
let search = '';
// Never answers by default: the path the page asks for is all most tests read.
let answer: (path: string) => unknown = () => new Promise(() => undefined);
// What the API was asked with each path, header by header.
const headersOf = new Map<string, Readonly<Record<string, string>>>();
async function api<T>(
  path: string,
  schema: z.ZodType<T>,
  options?: { headers?: Readonly<Record<string, string>> },
) {
  requests.push(path);
  headersOf.set(path, options?.headers ?? {});
  return schema.parse(await answer(path));
}

let root: Root | undefined;
beforeEach(() => {
  Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal('matchMedia', () =>
    Object.assign(new EventTarget(), {
      matches: false,
      media: '(prefers-reduced-motion: reduce)',
    }),
  );
});
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  requests.length = 0;
  headersOf.clear();
  landed = undefined;
  answer = () => new Promise(() => undefined);
  search = '';
  vi.unstubAllGlobals();
});

// A thousand steps take a moment to render here.
const settle = (assertion: () => void) =>
  vi.waitFor(
    async () => {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      assertion();
    },
    { timeout: 30_000 },
  );

async function open(id: string, cached?: unknown, topBar?: HTMLElement) {
  act(() => root?.unmount());
  const page = await JourneyPage({
    params: Promise.resolve({ journeyId: encodeURIComponent(id) }),
  });
  const container = document.createElement('div');
  root = createRoot(container);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  if (cached !== undefined)
    client.setQueryData(
      journeyKeys.inspection(
        { userId: 'user', orgId: 'org', workspaceId: 'workspace' },
        id,
      ),
      cached,
    );
  await act(async () => {
    root?.render(
      <QueryClientProvider client={client}>
        <TopBarActionsContext value={topBar ?? null}>
          <TooltipProvider>{page}</TooltipProvider>
        </TopBarActionsContext>
      </QueryClientProvider>,
    );
    await Promise.resolve();
  });
  return container;
}

// Fails if the page hands the screen its route segment as Next gave it,
// still encoded: the request then asks for `journey%253A…`, an ID the API
// does not hold, and every journey's page answers 404.
it('asks the API for the journey its link names', async () => {
  const id = 'journey:90b19ffd-1bdb-4f8d-9a26-2ee185012a64';
  await open(id);
  expect(requests).toEqual([
    `/v1/workspaces/workspace/journeys/${encodeURIComponent(id)}/inspection`,
  ]);
});

// Fails if the page shows a replaced journey as an error, or loses the
// selected event and the way back on the way to the journey it became.
it('sends the reader of a replaced journey to the journey it became', async () => {
  answer = () => Promise.resolve({ movedTo: 'journey:signin' });
  search = 'return=%2Fjourneys%3Fq%3Dclaude&event=docs';
  await open('journey:docs');
  await vi.waitFor(() => expect(landed).toBeDefined());

  const address = new URL(landed ?? '', 'https://app.example.com');
  expect(Object.fromEntries(address.searchParams)).toEqual({
    return: '/journeys?q=claude',
    event: 'docs',
  });
  answer = () => new Promise(() => undefined);
  search = address.search;
  requests.length = 0;
  await open(decodeURIComponent(address.pathname.slice('/journeys/'.length)));
  expect(requests).toEqual([
    `/v1/workspaces/workspace/journeys/${encodeURIComponent('journey:signin')}/inspection`,
  ]);
});

// Fails if a cached move sends the reader on before the read under way says
// where the journey is now: a later run can have moved it again, and the old
// target still exists, so the reader lands on the wrong journey with no error.
it('follows a move only once the current read has answered', async () => {
  const current = Promise.withResolvers<unknown>();
  answer = () => current.promise;
  await open('journey:docs', { movedTo: 'journey:old' });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(landed).toBeUndefined();
  await act(async () => {
    current.resolve({ movedTo: 'journey:now' });
    await current.promise;
  });
  await vi.waitFor(() => expect(landed).toBe('/journeys/journey%3Anow'));
});

const whole = inspectionFixture(1);
const facts = {
  journey: { ...whole.journey, steps: 20_000 },
  behaviour: whole.behaviour,
  visualization: {
    representation: whole.visualization.representation,
    computedAt: whole.visualization.computedAt,
    startedAt: whole.visualization.startedAt,
    endedAt: whole.visualization.endedAt,
    anchor: whole.visualization.anchor,
    signatures: 0,
    milestones: [],
  },
};
const pageAfter = (read: number): JourneyStepPage => ({
  ...onePage(whole),
  items: inspectionFixture(read + 100).steps.slice(read),
  nextCursor: String(read + 100),
  links: [],
});
const cursorOf = (path: string) =>
  Number(
    new URL(path, 'https://api.example.com').searchParams.get('cursor') ?? '0',
  );
const stepReads = () => requests.filter((path) => path.includes('/steps?'));
const factsReads = () =>
  requests.filter((path) => path.endsWith('/inspection'));
const buttonNamed = (container: HTMLElement, text: string) =>
  [...container.querySelectorAll('button')].find(
    (button) => button.textContent === text,
  );

// Fails if the page reads a long journey to its end unasked: 25,000 steps are
// 250 reads and a graph no browser should draw. Fails too if it stops short of
// a journey the bound covers, or the reader cannot go further.
it('reads a long journey up to its bound, then waits to be asked', async () => {
  answer = (path) =>
    path.endsWith('/inspection') ? facts : pageAfter(cursorOf(path));
  const container = await open('journey:long');
  await settle(() =>
    expect(container.textContent).toContain('Showing the first 1,000'),
  );
  expect(stepReads()).toHaveLength(10);
  expect(container.textContent).toContain('20,000 steps');
  const more = buttonNamed(container, inspectionCopy.readMore);
  if (more === undefined) throw new Error('No way to read further');
  await act(async () => {
    more.click();
    await Promise.resolve();
  });
  await settle(() =>
    expect(container.textContent).toContain('Showing the first 1,100'),
  );
  expect(stepReads()).toHaveLength(11);
}, 60_000);

// Fails if a failed read is asked again without end, takes the steps already
// on screen with it, or Retry does not pick the reading back up.
it('holds what it read when a page fails, until Retry reads on', async () => {
  let failing = true;
  answer = (path) => {
    if (path.endsWith('/inspection')) return facts;
    if (cursorOf(path) === 200 && failing)
      throw new ApiError(503, 'UPSTREAM_UNAVAILABLE', 'Try again in a moment.');
    return pageAfter(cursorOf(path));
  };
  const container = await open('journey:long');
  await settle(() =>
    expect(container.textContent).toContain(journeysCopy.journeyRefreshFailed),
  );
  expect(container.textContent).toContain('GET /page-0');
  expect(stepReads()).toHaveLength(3);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  expect(stepReads()).toHaveLength(3);
  failing = false;
  const retry = buttonNamed(container, apiCopy.retry);
  if (retry === undefined) throw new Error('No Retry');
  await act(async () => {
    retry.click();
    await Promise.resolve();
  });
  await settle(() =>
    expect(container.textContent).toContain('Showing the first 1,000'),
  );
}, 60_000);

// Fails if a later run's refused cursor takes the held view down, or offers
// to resend a cursor that can never work again, or never asks whether there
// is a new journey to apply: Retry would swap new steps under the old heading.
it('keeps the held view when a later run refuses its cursor', async () => {
  answer = (path) => {
    if (path.endsWith('/inspection')) return facts;
    if (cursorOf(path) === 200)
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        'This page link has expired.',
      );
    return pageAfter(cursorOf(path));
  };
  const container = await open('journey:long');
  await settle(() =>
    expect(container.textContent).toContain('This page link has expired.'),
  );
  expect(container.textContent).toContain('GET /page-0');
  expect(buttonNamed(container, apiCopy.retry)).toBeUndefined();
  expect(buttonNamed(container, inspectionCopy.readMore)).toBeUndefined();
  await settle(() => expect(factsReads()).toHaveLength(2));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  expect(factsReads()).toHaveLength(2);
}, 60_000);

// Fails if a run landing between the journey's read and its first page goes
// unnoticed: new steps would sit under the old heading with nothing to say so,
// and every later cursor would be valid for that new run.
it('notices a first page from a later run than its heading', async () => {
  answer = (path) =>
    path.endsWith('/inspection')
      ? facts
      : { ...pageAfter(cursorOf(path)), representation: 'a-later-run' };
  const container = await open('journey:long');
  await settle(() => expect(factsReads()).toHaveLength(2));
  expect(stepReads()).toHaveLength(1);
  expect(buttonNamed(container, inspectionCopy.readMore)).toBeUndefined();
}, 60_000);

// Fails if someone shows those steps while the journey is read again: another
// run's steps would sit under this heading's actor, counts and anchor.
it('shows no step of a later run under an earlier heading', async () => {
  answer = (path) =>
    path.endsWith('/inspection')
      ? facts
      : { ...pageAfter(cursorOf(path)), representation: 'a-later-run' };
  const container = await open('journey:long');
  await settle(() => expect(factsReads()).toHaveLength(2));
  expect(container.innerHTML).toContain(journeysCopy.loadingJourney);
}, 60_000);

// Fails if someone reads a heading's new run and leaves the reader waiting to
// apply an update of a page they never saw.
it('moves on to the later run by itself when no step was shown', async () => {
  answer = (path) => {
    if (path.endsWith('/inspection'))
      return factsReads().length > 1
        ? {
            ...facts,
            visualization: {
              ...facts.visualization,
              representation: 'a-later-run',
            },
          }
        : facts;
    return { ...pageAfter(cursorOf(path)), representation: 'a-later-run' };
  };
  const container = await open('journey:long');
  await settle(() =>
    expect(buttonNamed(container, inspectionCopy.readMore)).toBeDefined(),
  );
  expect(buttonNamed(container, inspectionCopy.applyUpdate)).toBeUndefined();
}, 60_000);

// Fails if someone treats a 404 on reading more as a dead end: a journey that
// moved answers 404 on its old id, and Retry would repeat it for good.
it('reads the journey again when reading more steps finds its id gone', async () => {
  let gone = false;
  answer = (path) => {
    if (path.endsWith('/inspection')) return facts;
    if (cursorOf(path) === 200) {
      gone = true;
      throw new ApiError(404, 'RECORD_NOT_FOUND', 'Gone');
    }
    return pageAfter(cursorOf(path));
  };
  await open('journey:long');
  await settle(() => expect(gone).toBe(true));
  await settle(() => expect(factsReads()).toHaveLength(2));
}, 60_000);

// Fails if an event simply not read yet is reported as gone from the journey.
it.each([
  ['pages remain', 'journey:long', inspectionCopy.selectedFurtherOn],
  ['nothing remains', 'journey:short', inspectionCopy.selectedMissing],
])(
  'says where a selected event is when %s',
  async (_, id, notice) => {
    search = 'event=event-999999';
    answer = (path) => {
      if (path.endsWith('/inspection')) return facts;
      return id === 'journey:short'
        ? { ...pageAfter(cursorOf(path)), nextCursor: null }
        : pageAfter(cursorOf(path));
    };
    const container = await open(id);
    await settle(() => expect(container.textContent).toContain(notice));
  },
  60_000,
);

// Fails if the Workflow attempts card comes back under the journey (production
// tracking is hidden, so the page must not even ask for attempts), or Refresh
// leaves the shell's top bar.
it('puts Refresh in the top bar and asks for no workflow attempts', async () => {
  const short = inspectionFixture(4);
  answer = (path) =>
    path.endsWith('/inspection')
      ? {
          ...facts,
          journey: short.journey,
          visualization: {
            ...facts.visualization,
            endedAt: short.visualization.endedAt,
          },
        }
      : onePage(short);
  const topBar = document.createElement('div');
  const container = await open('journey:short', undefined, topBar);
  await settle(() => expect(container.textContent).toContain('GET /page-1'));
  expect(requests.filter((path) => path.includes('attempts'))).toEqual([]);
  expect(container.textContent).not.toContain('Workflow attempts');
  const refresh = buttonNamed(topBar, inspectionCopy.refresh);
  if (refresh === undefined) throw new Error('No Refresh in the top bar');
  expect(buttonNamed(container, inspectionCopy.refresh)).toBeUndefined();
  await act(async () => {
    refresh.click();
    await Promise.resolve();
  });
  await settle(() => expect(factsReads()).toHaveLength(2));
});

const FIVE_OF_TWENTY_SIX = 'on 5 of 26 steps';
const other = (name: string, steps: number, basis = 'declared' as const) => ({
  name,
  basis,
  steps,
});
type Attributed = {
  /** Who walked it where nothing names them; Claude Code otherwise. */
  unnamed?: 'person' | 'unknown';
  signedIn?: boolean;
  attribution?: JourneyInspection['attribution'];
};

// The heading and the map's line of a 26-step journey, as the API answers a
// page that asks who took its steps, or an API from before it could say.
async function headingOf({ unnamed, signedIn, attribution }: Attributed) {
  const journey = inspectionFixture(26);
  answer = (path) =>
    path.endsWith('/inspection')
      ? {
          ...facts,
          journey: {
            ...journey.journey,
            actor: {
              ...journey.journey.actor,
              ...(unnamed === undefined
                ? {}
                : {
                    kind: unnamed,
                    name: null,
                    basis: unnamed === 'person' ? 'verified' : null,
                  }),
              signedIn: signedIn ?? false,
            },
          },
          visualization: {
            ...facts.visualization,
            endedAt: journey.visualization.endedAt,
          },
          ...(attribution !== undefined &&
          headersOf.get(path)?.[JOURNEY_ATTRIBUTION_HEADER] === 'true'
            ? { attribution }
            : {}),
        }
      : onePage(journey);
  const container = await open('journey:short');
  await settle(() => expect(container.textContent).toContain('GET /page-1'));
  return {
    heading: container.querySelector('[data-tour="actor"]')?.textContent ?? '',
    trace: container.querySelector('[role="treeitem"]')?.textContent ?? '',
  };
}

// Fails if someone puts the journey's name over steps only a guess joined (in
// the heading, the trace's first row or the map's), stops asking the API whose they are,
// calls the journey's own name another agent, or says "also" beside no name.
it.each([
  [
    'another agent',
    { attribution: { steps: 5, otherAgents: [other('Codex', 3)] } },
    'Also seen on unproven steps: Codex, on 3 steps',
  ],
  [
    'its own name again, and one name known two ways',
    {
      attribution: {
        steps: 5,
        otherAgents: [
          other('Codex', 1),
          other('Claude Code', 4),
          { ...other('Codex', 2), basis: 'verified' as const },
        ],
      },
    },
    'Also seen on unproven steps: Claude Code again, on 4 steps; Codex, on 3 steps',
  ],
  [
    'more agents than one line holds',
    {
      attribution: {
        steps: 5,
        otherAgents: ['A', 'B', 'C', 'D', 'E'].map((name) => other(name, 1)),
      },
    },
    'A, on 1 step; B, on 1 step; C, on 1 step; and 2 more agents',
  ],
])(
  'says how many steps the name covers, and who else was seen: %s',
  async (_, { attribution }, seen) => {
    const { heading, trace } = await headingOf({
      attribution: { ...attribution, signedIn: null },
    });
    expect(heading).toContain(FIVE_OF_TWENTY_SIX);
    expect(heading).toContain(seen);
    expect(trace).toContain(FIVE_OF_TWENTY_SIX);
    search = 'view=map';
    const page = await open('journey:short');
    const map = () =>
      page.querySelector(`section[aria-label="${mapCopy.title}"] header`);
    await settle(() => expect(map()).not.toBeNull());
    expect(map()?.textContent).toContain(FIVE_OF_TWENTY_SIX);
  },
);

// Fails if someone counts steps only under a name: a person is never named, and
// the account used on five steps says nothing of the guessed ones.
it('says how many steps a person covers', async () => {
  const { heading, trace } = await headingOf({
    unnamed: 'person',
    signedIn: true,
    attribution: {
      steps: 5,
      otherAgents: [other('Codex', 3)],
      signedIn: 'proven',
    },
  });
  expect(heading).toContain(journeysCopy.actor('person'));
  expect(heading).toContain(FIVE_OF_TWENTY_SIX);
  expect(heading).toContain('Also seen on unproven steps: Codex, on 3 steps');
  expect(trace).toContain(FIVE_OF_TWENTY_SIX);
});

it('names who was seen on the unproven steps of a journey with no name', async () => {
  const { heading } = await headingOf({
    unnamed: 'unknown',
    attribution: {
      steps: 5,
      otherAgents: [other('Codex', 3)],
      signedIn: null,
    },
  });
  expect(heading).toContain('Seen on unproven steps: Codex, on 3 steps');
  expect(heading).not.toContain('Also');
  expect(heading).not.toContain(FIVE_OF_TWENTY_SIX);
});

// Fails if someone shows a sign-in only a guess brought in as the journey's
// own, or doubts one that a proven step made.
it('says possibly signed in only where no proven step was', async () => {
  const guessed = await headingOf({
    signedIn: true,
    attribution: { steps: 5, otherAgents: [], signedIn: 'inferred' },
  });
  expect(guessed.heading).toContain(journeysCopy.maybeSignedIn);
  expect(guessed.heading).not.toContain(journeysCopy.signedIn);
  const proven = await headingOf({
    signedIn: true,
    attribution: { steps: 5, otherAgents: [], signedIn: 'proven' },
  });
  expect(proven.heading).toContain(journeysCopy.signedIn);
  expect(proven.heading).not.toContain(journeysCopy.maybeSignedIn);
});

// Fails if someone needs the attribution to draw the page: an API deployed
// before it sends none, and the heading reads as it did.
it('opens a journey whose API sends no attribution', async () => {
  const { heading } = await headingOf({ signedIn: true });
  expect(heading).toContain('Claude Code');
  expect(heading).toContain(journeysCopy.signedIn);
  expect(heading).not.toMatch(/ of 26|inferred/);
});

// Opens the third step from the Map tab, as a reader would: the third visit,
// edge then MCP then the edge again, through Show in trace; or the milestone
// the heading shows above both tabs.
async function chooseVisit(container: HTMLElement) {
  const visit = container.querySelectorAll(
    `aside[aria-label="${mapCopy.path}"] li button`,
  )[2];
  if (!(visit instanceof HTMLButtonElement)) throw new Error('No third visit');
  expect(visit.textContent).toContain(mapCopy.nthVisit(2));
  await act(async () => {
    visit.click();
    await Promise.resolve();
  });
  const show = buttonNamed(container, mapCopy.showInTrace);
  if (show === undefined) throw new Error('No Show in trace');
  await act(async () => {
    show.click();
    await Promise.resolve();
  });
}
async function chooseMilestone(container: HTMLElement) {
  const milestone = buttonNamed(container, inspectionCopy.phase('created'));
  if (milestone === undefined) throw new Error('No milestone');
  await act(async () => {
    milestone.click();
    await Promise.resolve();
  });
}

// Last in this file: its tab and selection are written to the address bar,
// which the page reads from then on in place of the mocked search params.
// Fails if "Show in trace" or a milestone leaves the reader on the map (the
// address keeps `view=map`, and the step's details are on the Trace tab), or
// selects a step other than the one chosen.
it.each([
  ['Show in trace on a visit', chooseVisit],
  ['a milestone in the heading', chooseMilestone],
])('opens a step chosen on the Map tab in the trace: %s', async (_, choose) => {
  const short = inspectionFixture(4);
  answer = (path) =>
    path.endsWith('/inspection')
      ? {
          ...facts,
          journey: short.journey,
          visualization: {
            ...facts.visualization,
            endedAt: short.visualization.endedAt,
            milestones: [
              { eventId: 'event-2', phase: 'created', claimMs: null },
            ],
          },
        }
      : onePage(short);
  const container = await open('journey:short');
  const tab = (name: string) =>
    [...container.querySelectorAll('[role="tab"]')].find(
      (trigger) => trigger.textContent === name,
    );
  await settle(() => expect(tab(mapCopy.map)).toBeDefined());
  await act(async () => {
    tab(mapCopy.map)?.dispatchEvent(
      new MouseEvent('mousedown', { bubbles: true, button: 0 }),
    );
    await Promise.resolve();
  });
  expect(tab(mapCopy.map)?.getAttribute('aria-selected')).toBe('true');

  await choose(container);

  expect(tab(mapCopy.trace)?.getAttribute('aria-selected')).toBe('true');
  expect(
    Object.fromEntries(new URLSearchParams(window.location.search)),
  ).toEqual({ event: 'event-2' });
  expect(container.textContent).toContain(inspectionCopy.eventNumber(2));
  window.history.replaceState(null, '', '/');
});
