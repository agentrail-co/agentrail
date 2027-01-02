import { describe, expect, it } from 'vitest';

import type { ActorStep } from '../../src/modules/journey-linking/actors.js';
import {
  behaviourView,
  storedBehaviourOf,
  storedIdentityOf,
} from '../../src/modules/journey-linking/behaviour.js';
import {
  identityOf,
  listHarnessOf,
} from '../../src/modules/journey-linking/identity.js';
import {
  NO_BEHAVIOUR,
  type JourneyBehaviour,
} from '../../src/ports/linking-engine.js';

const CHROME =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36';
const CLAUDE_DESKTOP =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Claude/20.315.0 Chrome/156.0.8078.75 Safari/537.36';

function step(
  actor: Partial<ActorStep['actor']> = {},
  over: Partial<Omit<ActorStep, 'actor'>> = {},
): ActorStep {
  return {
    id: 'e1',
    surface: 'edge',
    kind: 'http.request',
    method: 'GET',
    driver: null,
    principal: null,
    ...over,
    actor: {
      egress: null,
      userAgent: null,
      client: null,
      clientVersion: null,
      protocol: null,
      accept: null,
      fetchMetadata: null,
      network: null,
      signature: null,
      verifiedBot: null,
      transport: null,
      ...actor,
    },
  };
}

function readIdentity(
  steps: readonly ActorStep[],
  read: JourneyBehaviour = NO_BEHAVIOUR,
) {
  const identity = identityOf(steps, read, steps);
  const stored = storedBehaviourOf(read, identity.actor, steps);
  const view = behaviourView(stored, storedIdentityOf(identity));
  return { identity, view, listHarness: listHarnessOf(identity) };
}

const NO_MATCH_WIRE: JourneyBehaviour = {
  ...NO_BEHAVIOUR,
  wire: { state: 'no_match', read: 3, matched: 0, harness: null },
};

const CLAUDE_CODE = 'claude-code/2.1.318';
/** An edge step that says it is a CLI and navigates as a browser does. */
const NAVIGATING_CLI = step({
  userAgent: CLAUDE_CODE,
  fetchMetadata: { site: 'none', mode: 'navigate', dest: 'document' },
});
/** The app server's span of the same request, which records no `Sec-Fetch-*`. */
const BACKEND_SPAN = step(
  { userAgent: CLAUDE_CODE },
  { id: 'e2', surface: 'http' },
);

/** An MCP `POST` refused before its body, and so its `clientInfo`, was read. */
const MCP_REFUSED = {
  surface: 'mcp',
  kind: 'mcp.request',
  method: 'POST',
} as const;
const CLAUDE_CODE_WIRE = {
  ...NO_BEHAVIOUR,
  harness: {
    kind: 'named',
    name: 'Claude Code',
    rule: 'claude-code-mcp',
    measuredOn: '2.1.318',
    evidenceEventIds: ['e1'],
  },
  wire: { state: 'matched', read: 1, matched: 1, harness: 'Claude Code' },
} satisfies JourneyBehaviour;

describe('declared harness behavioural validation', () => {
  // This test fails if someone lets a curl/library/browser MCP POST declaring
  // a harness with wireReading.state = 'no_match' pass as a named harness
  // instead of surfacing a conflict, or falsely flags a non-wire-measured
  // harness using Node's default fetch or a wire-measured harness version
  // bump carrying its own user agent.
  it('flags MCP client spoofs from curl, generic libraries, or desktop browsers while allowing non-library version drift', () => {
    const curlCodex = readIdentity(
      [
        step(
          { client: 'codex', clientVersion: '1', userAgent: 'curl/8.5.0' },
          { surface: 'mcp', kind: 'mcp.initialize', method: 'POST' },
        ),
      ],
      NO_MATCH_WIRE,
    );
    expect(curlCodex.listHarness).toBeNull();
    expect(curlCodex.view).toMatchObject({
      harness: null,
      disagreement: { declared: 'Codex', behaved: 'curl' },
      harnessState: {
        state: 'conflict',
        names: ['Codex', 'curl'],
        wire: 'no_match',
      },
    });

    const curlOpenClaw = readIdentity(
      [
        step(
          { client: 'openclaw', clientVersion: '1', userAgent: 'curl/8.5.0' },
          { surface: 'mcp', kind: 'mcp.initialize', method: 'POST' },
        ),
      ],
      NO_MATCH_WIRE,
    );
    expect(curlOpenClaw.listHarness).toBeNull();
    expect(curlOpenClaw.view?.disagreement).toEqual({
      declared: 'OpenClaw',
      behaved: 'curl',
    });

    const urllibClaude = readIdentity(
      [
        step(
          { client: 'claude-code', userAgent: 'Python-urllib/3.12' },
          { surface: 'mcp', kind: 'mcp.initialize', method: 'POST' },
        ),
      ],
      NO_MATCH_WIRE,
    );
    expect(urllibClaude.listHarness).toBeNull();
    expect(urllibClaude.view?.disagreement).toEqual({
      declared: 'Claude Code',
      behaved: 'Python client',
    });

    const chromeOpenClaw = readIdentity(
      [
        step(
          { client: 'openclaw', userAgent: CHROME },
          { surface: 'mcp', kind: 'mcp.initialize', method: 'POST' },
        ),
      ],
      NO_MATCH_WIRE,
    );
    expect(chromeOpenClaw.listHarness).toBeNull();
    expect(chromeOpenClaw.view?.disagreement).toEqual({
      declared: 'OpenClaw',
      behaved: 'a web browser',
    });

    // A non-wire-measured harness (Gemini CLI) using Node's default fetch stays declared.
    const geminiOnNode = readIdentity(
      [
        step(
          { client: 'gemini-cli-mcp-client', userAgent: 'node' },
          { surface: 'mcp', kind: 'mcp.initialize', method: 'POST' },
        ),
      ],
      NO_MATCH_WIRE,
    );
    expect(geminiOnNode.listHarness).toBe('Gemini CLI');
    expect(geminiOnNode.view?.disagreement).toBeNull();
    expect(geminiOnNode.view?.harnessState).toMatchObject({
      state: 'named',
      wire: 'no_match',
    });

    // Cursor (`cursor-vscode` / `Cursor`) on Node `undici` stays declared (soft tier), never conflict.
    for (const client of ['cursor-vscode', 'Cursor'] as const) {
      const cursorOnNode = readIdentity(
        [
          step(
            { client, userAgent: 'node' },
            { surface: 'mcp', kind: 'mcp.initialize', method: 'POST' },
          ),
        ],
        NO_MATCH_WIRE,
      );
      expect(cursorOnNode.listHarness).toBe('Cursor');
      expect(cursorOnNode.view?.disagreement).toBeNull();
      expect(cursorOnNode.view?.harnessState).toMatchObject({
        state: 'named',
        wire: 'no_match',
      });
    }

    // Multi-step MCP journey: one conforming harness-UA step prevents flagging a conflict.
    const mixedMultiStep = readIdentity(
      [
        step(
          {
            client: 'claude-code',
            userAgent: 'claude-code/2.3.0 (sdk-cli)',
          },
          { id: 'e1', surface: 'mcp', kind: 'mcp.initialize', method: 'POST' },
        ),
        step(
          { client: 'claude-code', userAgent: 'node' },
          { id: 'e2', surface: 'mcp', kind: 'tool.call', method: 'POST' },
        ),
      ],
      NO_MATCH_WIRE,
    );
    expect(mixedMultiStep.listHarness).toBe('Claude Code');
    expect(mixedMultiStep.view?.disagreement).toBeNull();

    // A wire-measured harness shipping a new version with its own UA stays declared (soft tier).
    const claudeVersionDrift = readIdentity(
      [
        step(
          {
            client: 'claude-code',
            clientVersion: '2.2.0',
            userAgent: 'claude-code/2.2.0 (cli)',
          },
          { surface: 'mcp', kind: 'mcp.initialize', method: 'POST' },
        ),
      ],
      NO_MATCH_WIRE,
    );
    expect(claudeVersionDrift.listHarness).toBe('Claude Code');
    expect(claudeVersionDrift.view?.disagreement).toBeNull();
    expect(claudeVersionDrift.view?.harnessState).toMatchObject({
      state: 'named',
      wire: 'no_match',
    });
  });

  // This test fails if someone accepts a browser-UA harness on edge whose
  // TLS JA4 or missing Sec-Fetch-* headers contradict a desktop browser, or
  // falsely flags a genuine browser-UA harness carrying h2 JA4 + Sec-Fetch-*.
  it('cross-checks browser-UA harnesses on edge against JA4 and Sec-Fetch headers', () => {
    const spoofedNoSecFetch = readIdentity([
      step({
        userAgent: CLAUDE_DESKTOP,
        network: {
          asn: null,
          country: 'US',
          ja4: 't13d1713h1_5b57614c22b0_3d5424432f57',
        },
        transport: {
          headerNames: 'accept,accept-encoding,host,user-agent',
          acceptEncoding: 'gzip, br',
        },
      }),
    ]);
    expect(spoofedNoSecFetch.listHarness).toBeNull();
    expect(spoofedNoSecFetch.view).toMatchObject({
      harness: null,
      disagreement: {
        declared: 'Claude Desktop',
        behaved: 'a non-browser client',
      },
      harnessState: {
        state: 'conflict',
        names: ['Claude Desktop', 'a non-browser client'],
      },
    });

    const spoofedLegacyTls = readIdentity([
      step({
        userAgent: CLAUDE_DESKTOP,
        network: {
          asn: null,
          country: 'US',
          ja4: 't11d1516h2_8daaf6152771_806a8c22fdea',
        },
        fetchMetadata: { site: 'same-origin', mode: 'cors', dest: 'empty' },
      }),
    ]);
    expect(spoofedLegacyTls.listHarness).toBeNull();
    expect(spoofedLegacyTls.view?.disagreement).toEqual({
      declared: 'Claude Desktop',
      behaved: 'a non-browser client',
    });

    const genuineClaudeDesktop = readIdentity([
      step({
        userAgent: CLAUDE_DESKTOP,
        network: {
          asn: null,
          country: 'US',
          ja4: 't13d1516h2_8daaf6152771_806a8c22fdea',
        },
        fetchMetadata: {
          site: 'same-origin',
          mode: 'cors',
          dest: 'empty',
        },
        transport: {
          headerNames:
            'accept,accept-encoding,host,sec-fetch-dest,sec-fetch-mode,sec-fetch-site,user-agent',
          acceptEncoding: 'gzip, deflate, br, zstd',
        },
      }),
    ]);
    expect(genuineClaudeDesktop.listHarness).toBe('Claude Desktop');
    expect(genuineClaudeDesktop.view?.disagreement).toBeNull();

    // Verified Web Bot Auth signature outranks heuristic edge header checks.
    const verifiedManus = readIdentity([
      step({
        userAgent: `${CHROME} Manus-User/1.0`,
        signature: {
          agent: 'https://api.manus.im',
          keyId: 'k1',
          outcome: 'verified',
        },
        transport: {
          headerNames: 'accept,accept-encoding,host,user-agent',
          acceptEncoding: 'gzip, br',
        },
      }),
    ]);
    expect(verifiedManus.listHarness).toBe('Manus');
    expect(verifiedManus.view?.disagreement).toBeNull();

    // When edge captured neither JA4 nor headers, abstain cleanly.
    const noHeadersCaptured = readIdentity([
      step({ userAgent: CLAUDE_DESKTOP }),
    ]);
    expect(noHeadersCaptured.listHarness).toBe('Claude Desktop');
    expect(noHeadersCaptured.view?.disagreement).toBeNull();
  });

  // This test fails if someone accepts a CLI/programmatic harness UA on a
  // browser document navigation or human-driven page, or falsely flags an
  // OAuth hybrid journey where a human browser step sits beside a real MCP
  // harness step.
  it('flags programmatic harness UAs on browser navigations or person-driven pages without flagging OAuth hybrid journeys', () => {
    const browserSpoofingClaudeCode = readIdentity([
      step({
        userAgent: 'claude-code/2.1.355 (sdk-cli)',
        fetchMetadata: {
          site: 'none',
          mode: 'navigate',
          dest: 'document',
        },
      }),
    ]);
    expect(browserSpoofingClaudeCode.listHarness).toBeNull();
    expect(browserSpoofingClaudeCode.view?.disagreement).toEqual({
      declared: 'Claude Code',
      behaved: 'a web browser',
    });

    const personDriverSpoofingGrokBot = readIdentity([
      step(
        { userAgent: 'Cursor-GrokBot-HTTP/1.0' },
        { surface: 'browser', kind: 'page.view', driver: 'person' },
      ),
    ]);
    expect(personDriverSpoofingGrokBot.listHarness).toBeNull();
    expect(personDriverSpoofingGrokBot.view?.disagreement).toEqual({
      declared: 'Grok Bot',
      behaved: 'a web browser',
    });

    // OAuth hybrid: human approves in Chrome, then Codex calls MCP.
    const oauthHybrid = readIdentity([
      step(
        {
          userAgent: CHROME,
          fetchMetadata: {
            site: 'same-origin',
            mode: 'navigate',
            dest: 'document',
          },
        },
        { id: 'e1', surface: 'edge', driver: 'person' },
      ),
      step(
        {
          client: 'codex-mcp-client',
          userAgent: 'codex-mcp-client/0.180.0',
        },
        { id: 'e2', surface: 'mcp', kind: 'mcp.initialize', method: 'POST' },
      ),
    ]);
    expect(oauthHybrid.listHarness).toBe('Codex');
    expect(oauthHybrid.view?.disagreement).toBeNull();
  });

  // This test fails if someone lets a backend span, which records neither
  // `Sec-Fetch-*` nor a driver, clear a CLI harness UA seen navigating like a
  // browser at the edge.
  it('flags a browser-spoofed CLI at the edge when backend spans repeat its UA', () => {
    const { view, listHarness } = readIdentity([NAVIGATING_CLI, BACKEND_SPAN]);
    expect(listHarness).toBeNull();
    expect(view?.harnessState).toMatchObject({
      state: 'conflict',
      names: ['Claude Code', 'a web browser'],
    });
  });

  // This test fails if someone lets a page's own events, which never carry
  // `Sec-Fetch-*`, clear that navigation where nobody could be seen driving:
  // a click has no driver, and a page with too few frames an unknown one.
  it.each([
    ['ui.click', null],
    ['page.view', 'unknown'],
  ] as const)('flags it beside a %s driven by %s', (kind, driver) => {
    const { view } = readIdentity([
      NAVIGATING_CLI,
      step(
        { userAgent: CLAUDE_CODE },
        { id: 'e2', surface: 'browser', kind, driver },
      ),
    ]);
    expect(view?.harnessState).toMatchObject({
      state: 'conflict',
      names: ['Claude Code', 'a web browser'],
    });
  });

  // This test fails if someone drops an edge step with no `Sec-Fetch-*` from
  // the steps that could show a browser: at the edge its absence is a real
  // CLI's sign, so one navigation beside it is no contradiction.
  it('keeps a CLI declared when another edge step of its shows no browser', () => {
    const { view } = readIdentity([
      NAVIGATING_CLI,
      step({ userAgent: CLAUDE_CODE }, { id: 'e2' }),
    ]);
    expect(view?.harness).toEqual({ name: 'Claude Code', basis: 'declared' });
    expect(view?.disagreement).toBeNull();
  });

  // This test fails if someone reads a contradiction out of backend spans
  // alone, which can show no browser.
  it('keeps a CLI declared when only backend spans carry its UA', () => {
    const { view } = readIdentity([BACKEND_SPAN]);
    expect(view?.harness).toEqual({ name: 'Claude Code', basis: 'declared' });
  });

  // This test fails if someone names a client that gave no `clientInfo` after
  // the wire row its calls matched, though its user agent names its own
  // product, loses the version that user agent gave, or keeps one longer than
  // a client's own version may be.
  it.each([
    ['example-agent/0.1.0', 'example-agent', ['0.1.0']],
    ['ExampleAgent/2.0 node/24', 'ExampleAgent', ['2.0']],
    ['example-agent', 'example-agent', []],
    [`example-agent/${'1'.repeat(129)}`, 'example-agent', []],
  ])(
    'names a client by its own user agent: %s',
    (userAgent, name, versions) => {
      const { view } = readIdentity(
        [step({ userAgent }, MCP_REFUSED)],
        CLAUDE_CODE_WIRE,
      );
      expect(view?.harness).toEqual({ name, basis: 'declared' });
      expect(view?.harnessState).toMatchObject({
        state: 'named',
        names: [name],
        versions,
        wire: 'matched',
        row: { name: 'Claude Code', measuredOn: '2.1.318' },
        alsoDeclared: false,
      });
    },
  );

  // This test fails if someone takes an HTTP library, a runtime, a browser, a
  // crawler or a listed CLI for a client's own name.
  it.each([
    ['curl/8.5.0', null],
    ['node', null],
    ['undici', null],
    ['axios/1.15.2', null],
    ['Python-urllib/3.12', null],
    ['python-httpx/0.28.1', null],
    ['Go-http-client/2.0', null],
    ['Python/3.12 aiohttp/3.9.1', null],
    ['okhttp/4.12.0', 'Claude Code'],
    ['Bun/1.3.0', 'Claude Code'],
    ['GitHub CLI 2.40.0', 'Claude Code'],
    ['ExampleSpider/2.1', 'Claude Code'],
    ['ExampleSpider/2.1 node/24', null],
    [CHROME, 'Claude Code'],
  ])('takes no client name from %s', (userAgent, name) => {
    const { view } = readIdentity(
      [step({ userAgent }, MCP_REFUSED)],
      CLAUDE_CODE_WIRE,
    );
    expect(view?.harness ?? null).toEqual(
      name === null ? null : { name, basis: 'observed' },
    );
  });

  // This test fails if someone names a listed MCP client that is no harness
  // by the user agent of its later calls, which carry no `clientInfo`, whether
  // or not the row cites the `initialize` that named it.
  it.each([
    ['cited', ['e1', 'e2']],
    ['not cited', ['e2']],
  ])('takes no client name beside a named one, %s', (_, evidenceEventIds) => {
    const userAgent = 'example-connector/1.0';
    const { view } = readIdentity(
      [
        step(
          { client: 'claude-ai', userAgent },
          { surface: 'mcp', kind: 'mcp.initialize', method: 'POST' },
        ),
        step(
          { userAgent },
          { id: 'e2', surface: 'mcp', kind: 'tool.call', method: 'POST' },
        ),
      ],
      {
        ...CLAUDE_CODE_WIRE,
        harness: { ...CLAUDE_CODE_WIRE.harness, evidenceEventIds },
      },
    );
    expect(view?.harness).toEqual({ name: 'Claude Code', basis: 'observed' });
  });

  // This test fails if someone reads the name from steps the row did not
  // match: a customer's own service on the journey would name the agent.
  it('takes no client name from a step the wire row does not cite', () => {
    const { view } = readIdentity(
      [
        step({ userAgent: 'example-service/3.0' }, { id: 'e0' }),
        step({}, MCP_REFUSED),
      ],
      CLAUDE_CODE_WIRE,
    );
    expect(view?.harness).toEqual({ name: 'Claude Code', basis: 'observed' });
  });

  // This test fails if someone writes newly added harness rules into legacy
  // `detail.behaviour.harness`, breaking strict `storedBehaviourSchema` reads
  // on older API tasks during a rolling deploy or rollback, or drops them from
  // `detail.identity` / `behaviourView`.
  it('omits newly added harness rules from legacy storedBehaviour while preserving observed identity', () => {
    const opencodeRead: JourneyBehaviour = {
      harness: {
        kind: 'named',
        name: 'OpenCode',
        rule: 'opencode-mcp-ordered',
        measuredOn: '2.6.7',
        evidenceEventIds: ['e1'],
      },
      mixed: null,
      wire: { state: 'matched', read: 1, matched: 1, harness: 'OpenCode' },
      model: null,
    };
    const steps = [
      step(
        { client: 'opencode', userAgent: 'opencode/2.6.7' },
        { surface: 'mcp', kind: 'mcp.server/discover', method: 'POST' },
      ),
    ];
    const identity = identityOf(steps, opencodeRead, steps);
    const stored = storedBehaviourOf(opencodeRead, identity.actor, steps);
    const view = behaviourView(stored, storedIdentityOf(identity));
    expect(stored.harness).toBeNull();
    expect(view?.harness).toEqual({ name: 'OpenCode', basis: 'observed' });
    expect(view?.harnessState).toMatchObject({
      state: 'named',
      wire: 'matched',
      alsoDeclared: true,
      row: { name: 'OpenCode', measuredOn: '2.6.7' },
    });
  });
});
