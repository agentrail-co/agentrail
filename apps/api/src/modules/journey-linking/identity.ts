import type {
  JourneyActor,
  JourneyActorBasis,
  JourneyHarnessState,
  JourneyBehaviourView,
  JourneyOperatorVia,
} from '@agentrail/contracts';
import {
  ownName,
  productTokensOf,
  type ProductToken,
} from '@agentrail/agent-identity';
import { ACTOR_LIMITS } from '@agentrail/capture-schema';
import type {
  JourneyBehaviour,
  WireRead as WireReading,
} from '../../ports/linking-engine.js';

import {
  AGENT_KINDS,
  agentNamed,
  agentOfCliAgent,
  agentOfClient,
  agentOfClientId,
  agentOfUserAgent,
  operatorOf,
  signerOf,
} from '../../domain/agent-names.js';
import { unlistedCrawlerOf } from '../../domain/declared-crawler.js';
import { actorOf, signedInOf, type ActorStep } from './actors.js';

/**
 * Who a journey is, from its proven steps alone, in one place: the list's
 * row and the journey's page are both written from what this returns, so the
 * two cannot disagree. A step joined by inference shows in the journey and names
 * nothing of it.
 *
 * Three facts are kept apart. Who walked it (`actor`): its kind, name and how
 * that is known. Who runs the agent (`operator`): what a verified signature,
 * an operator's OAuth client or a platform-verified bot proves, which is a
 * company, never a harness. Which harness made the calls (`harness`): what
 * the wire showed, what the steps declared, and what a check named, with two
 * of them on one journey kept as a state, not dropped.
 */

export interface JourneyOperator {
  /** The company; null where the platform verified a bot no list names. */
  readonly name: string | null;
  readonly via: JourneyOperatorVia;
  /** What kind of bot the platform verified it as; null for any other check. */
  readonly category: string | null;
}

export interface JourneyHarness {
  readonly state: JourneyHarnessState;
  /** The one harness a member is shown; null where mixed or in conflict. */
  readonly name: string | null;
  /**
   * Every harness it showed or said: the one where named; where mixed, each
   * that made calls; in conflict, what was declared or checked, then what the
   * wire showed.
   */
  readonly names: readonly string[];
  readonly basis: 'verified' | 'observed' | 'declared';
  /** The versions its steps gave the named harness, sorted; empty where none. */
  readonly versions: readonly string[];
  /**
   * What a wire row could read of its calls: `matched` where a row named the
   * harness or two rows matched, `no_match` where calls were read and no row
   * named one (none matched, or a row's few were outnumbered), or `not_read`
   * where no proven step was an MCP `POST` carrying its `Accept` and header
   * names (a source that sends no header names, or steps of another kind,
   * a CLI's or a page's), which is not a no.
   */
  readonly wire: 'matched' | 'no_match' | 'not_read';
  /** The harness a row was measured on, where one matched: what wrote the calls. */
  readonly row: { readonly name: string; readonly measuredOn: string } | null;
  /** Whether its steps also declared the harness a row named. */
  readonly alsoDeclared: boolean;
}

export interface JourneyIdentity {
  readonly actor: JourneyActor;
  readonly operator: JourneyOperator | null;
  readonly harness: JourneyHarness | null;
  readonly model: JourneyBehaviourView['model'];
  /**
   * Why the wire rows named its harness or named none, kept whether or not
   * any harness was named, so a journey whose calls matched no row and one
   * none of whose calls recorded its `Accept` and header names are told
   * apart; null for a journey with no MCP `POST`.
   */
  readonly wireReading: WireReading | null;
}

/** An OAuth client id that is a client metadata URL on a known operator's host. */
function operatorClient(step: ActorStep): string | null {
  const { principal } = step;
  const client = principal?.kind === 'oauth_client' ? principal.client : null;
  return client?.startsWith('https://') === true && signerOf(client) !== null
    ? client
    : null;
}

/**
 * Whether a check names this agent, rather than a credential sitting beside
 * its own word. A signature proves control of a host, so it counts only on a
 * known operator's. An OAuth client counts only where the id its token was
 * issued to is an HTTPS URL on a known operator's host: a client id elsewhere
 * is whatever its host chose to put in the path, and what a client calls
 * itself (`actor.client`) is its own text, never a token's. A registered
 * agent's credential proves the registration and says nothing of the name it
 * gave.
 */
export function checkedName(
  name: string,
  steps: readonly ActorStep[],
): boolean {
  return steps.some((step) => {
    const { signature } = step.actor;
    if (signature?.outcome === 'verified')
      return operatorOf(signature.agent) === name;
    const client = operatorClient(step);
    return client !== null && agentOfClientId(client)?.name === name;
  });
}

/** Who runs the agent, where a check says: a signature, then an OAuth client, then the platform's word. */
function operatorOfSteps(steps: readonly ActorStep[]): JourneyOperator | null {
  for (const { actor } of steps) {
    const { signature } = actor;
    if (signature?.outcome !== 'verified') continue;
    const signer = signerOf(signature.agent);
    // A signature on a host no list names proves that host's control: its
    // owner is the host, as the actor's name is.
    return {
      name:
        signer?.operator ??
        (URL.parse(signature.agent)?.hostname ?? signature.agent).toLowerCase(),
      via: 'signature',
      category: null,
    };
  }
  for (const step of steps) {
    const client = operatorClient(step);
    const signer = client === null ? null : signerOf(client);
    if (signer !== null)
      return { name: signer.operator, via: 'oauth_client', category: null };
  }
  for (const { actor } of steps) {
    if (actor.verifiedBot === null) continue;
    return {
      name:
        agentOfUserAgent(actor.userAgent, AGENT_KINDS)?.agent.operator ?? null,
      via: 'verified_bot',
      category: actor.verifiedBot.category,
    };
  }
  return null;
}

/**
 * The harnesses the steps declare, each with the versions they gave it: an
 * MCP client's name or a user agent, and on a request a customer's CLI made,
 * the agent it detected running it, with the version it read.
 */
function declaredHarnesses(
  steps: readonly ActorStep[],
): Map<string, Set<string>> {
  const declared = new Map<string, Set<string>>();
  const add = (name: string, version: string | null) => {
    const versions = declared.get(name) ?? new Set<string>();
    if (version !== null) versions.add(version);
    declared.set(name, versions);
  };
  for (const { actor, cli } of steps) {
    const detected = agentOfCliAgent(cli?.agent ?? null);
    if (detected !== null) add(detected.name, cli?.agentVersion ?? null);
    const named = agentNamed(actor.client, actor.userAgent);
    if (named?.agent.type !== 'harness') continue;
    // A name from `clientInfo` carries its version beside it, which an SDK
    // may send empty (no version, as the recorder stores one) or leave off a
    // call that is no `initialize`; then the user agent's, where it names the
    // same harness (`codex-mcp-client/0.166.0`).
    const clientVersion =
      actor.clientVersion === '' ? null : actor.clientVersion;
    const byUserAgent = agentOfUserAgent(actor.userAgent, ['harness']);
    add(
      named.agent.name,
      named.version ??
        clientVersion ??
        (byUserAgent?.agent === named.agent ? byUserAgent.version : null),
    );
  }
  return declared;
}

/** The harness an operator's OAuth client names, where one does. */
function checkedHarness(steps: readonly ActorStep[]): string | null {
  for (const step of steps) {
    const client = operatorClient(step);
    const agent = client === null ? null : agentOfClientId(client);
    if (agent?.type === 'harness') return agent.name;
  }
  return null;
}

/**
 * What a wire row could read of the calls: none read is not none matched,
 * and a row whose few calls were outnumbered named nothing, so beside a
 * declared harness it never reads as a match.
 */
function wireOf(read: JourneyBehaviour): JourneyHarness['wire'] {
  if (read.wire === null || read.wire.read === 0) return 'not_read';
  return read.wire.state === 'matched' || read.wire.state === 'mixed'
    ? 'matched'
    : 'no_match';
}

/** The versions the steps of one MCP client gave beside its name. */
function clientVersionsOf(
  steps: readonly ActorStep[],
  client: string,
): ReadonlySet<string> {
  return new Set(
    steps.flatMap(({ actor }) =>
      actor.client === client &&
      actor.clientVersion !== null &&
      actor.clientVersion !== ''
        ? [actor.clientVersion]
        : [],
    ),
  );
}

/** The first name a proven step's MCP client gave itself that the list does not know. */
function unlistedClient(steps: readonly ActorStep[]): string | null {
  for (const { actor } of steps)
    if (actor.client !== null && agentNamed(actor.client, null) === null)
      return actor.client;
  return null;
}

/**
 * HTTP libraries and runtimes by the name their default user agent starts
 * with, beside those the list types a library: programs anyone may run, so
 * none is a client's own name. `Python/3.12 aiohttp/3.9` starts with its
 * runtime, which is why runtimes are here too.
 */
const HTTP_CLIENTS: ReadonlySet<string> = new Set([
  'apache-httpclient',
  'bun',
  'dart',
  'deno',
  'faraday',
  'go-resty',
  'got',
  'guzzlehttp',
  'httpie',
  'httpx',
  'java',
  'java-http-client',
  'ktor-client',
  'libcurl',
  'libwww-perl',
  'node.js',
  'okhttp',
  'php',
  'postmanruntime',
  'python',
  'python-urllib3',
  'reqwest',
  'restsharp',
  'ruby',
  'wget',
]);

/**
 * The product a user agent names as its own client, where no list knows it:
 * `example-agent` in `example-agent/0.1.0`, whatever it runs on after that.
 * Null for a browser, which names no one, a crawler, an HTTP library, and
 * whatever the list names.
 */
function unlistedProduct(
  userAgent: string | null,
): { readonly name: string; readonly version: string | null } | null {
  const name = userAgent === null ? null : ownName(userAgent);
  if (name === null || name.length > ACTOR_LIMITS.clientText) return null;
  const isOwn = (token: ProductToken) => token.name === name.toLowerCase();
  const own = productTokensOf(userAgent).find(isOwn);
  // Not among its tokens: the user agent is too long to be read.
  if (own === undefined) return null;
  if (
    HTTP_CLIENTS.has(own.name) ||
    // With a version, which the list asks of most libraries (`axios/`).
    agentOfUserAgent(`${name}/1`) !== null ||
    agentOfUserAgent(userAgent, [...AGENT_KINDS, 'cli']) !== null ||
    unlistedCrawlerOf(userAgent) !== null ||
    // By its name alone: a library after it (`ExampleSpider/2.1 node/24`)
    // puts the whole user agent on the list, where no crawler is read.
    unlistedCrawlerOf(name) !== null
  )
    return null;
  const { version } = own;
  return {
    name,
    version:
      version !== null && version.length <= ACTOR_LIMITS.clientText
        ? version
        : null,
  };
}

/** The proven steps a wire row cites as the calls it matched. */
function citedSteps(
  steps: readonly ActorStep[],
  harness: JourneyBehaviour['harness'],
): readonly ActorStep[] {
  const ids = new Set(harness?.evidenceEventIds);
  return steps.filter((step) => step.id !== undefined && ids.has(step.id));
}

/**
 * The name the calls a row matched gave in their user agent, where no step
 * named an MCP client: a call refused before its body was read, or not an
 * `initialize`, has no `clientInfo`. A client named on any step, cited or
 * not, already says who called, so a later call's user agent is not asked.
 * Only the cited calls' are: a customer's own service or CLI elsewhere on the
 * journey did not write them.
 */
function unlistedCaller(
  steps: readonly ActorStep[],
  harness: JourneyBehaviour['harness'],
): { readonly name: string; readonly versions: ReadonlySet<string> } | null {
  if (steps.some(({ actor }) => actor.client !== null)) return null;
  const products = citedSteps(steps, harness).flatMap(({ actor }) => {
    const product = unlistedProduct(actor.userAgent);
    return product === null ? [] : [product];
  });
  const [first] = products;
  if (first === undefined) return null;
  return {
    name: first.name,
    versions: new Set(
      products.flatMap(({ name, version }) =>
        name === first.name && version !== null ? [version] : [],
      ),
    ),
  };
}

/** The three shapes a harness takes, over what the steps declared and the wire read. */
function harnessShapes(
  declared: ReadonlyMap<string, ReadonlySet<string>>,
  read: JourneyBehaviour,
) {
  const observed = read.harness;
  const base = {
    wire: wireOf(read),
    row:
      observed === null
        ? null
        : { name: observed.name, measuredOn: observed.measuredOn },
    alsoDeclared: observed !== null && declared.has(observed.name),
    versions: [],
  };
  return {
    named: (
      name: string,
      basis: JourneyHarness['basis'],
      versions: ReadonlySet<string> = declared.get(name) ?? new Set(),
    ): JourneyHarness => ({
      ...base,
      state: 'named',
      name,
      names: [name],
      basis,
      versions: [...versions].sort(),
    }),
    conflict: (
      claimed: string,
      behaved: string,
      basis: JourneyHarness['basis'],
    ): JourneyHarness => ({
      ...base,
      state: 'conflict',
      name: null,
      names: [claimed, behaved],
      basis,
    }),
    mixed: (
      names: readonly string[],
      basis: JourneyHarness['basis'],
    ): JourneyHarness => ({
      ...base,
      state: 'mixed',
      name: null,
      names: [...names].sort(),
      basis,
    }),
  };
}

/**
 * Whether every proven step cited as wire evidence declared a generic HTTP
 * library (`Python-urllib`, `curl`, `Go-http-client`, …). A library whose
 * header set happens to collide with a harness row behind a sorting proxy is
 * that library, not the harness.
 */
function evidenceOnlyFromLibrary(
  steps: readonly ActorStep[],
  harness: JourneyBehaviour['harness'],
): boolean {
  if (harness === null || harness.evidenceEventIds.length === 0) return false;
  const matched = citedSteps(steps, harness);
  return (
    matched.length === new Set(harness.evidenceEventIds).size &&
    matched.every(
      (step) => agentOfUserAgent(step.actor.userAgent, ['library']) !== null,
    )
  );
}

function observedHarness(
  steps: readonly ActorStep[],
  declared: ReadonlyMap<string, ReadonlySet<string>>,
  wireHarness: JourneyBehaviour['harness'],
  behaved: string,
  named: ReturnType<typeof harnessShapes>['named'],
): JourneyHarness | null {
  if (declared.size === 0) {
    // Its own name, on a client no list knows: the row is the library it
    // runs on, which the page says beside it.
    const own = unlistedClient(steps);
    if (own !== null)
      return named(own, 'declared', clientVersionsOf(steps, own));
    const caller = unlistedCaller(steps, wireHarness);
    if (caller !== null) return named(caller.name, 'declared', caller.versions);
    if (evidenceOnlyFromLibrary(steps, wireHarness)) return null;
  }
  return named(behaved, 'observed');
}

/** A harness the wire showed other than the one a check named; null where none. */
function otherThan(checked: string, read: JourneyBehaviour): string | null {
  const behaved = read.harness?.name ?? null;
  return (
    read.mixed?.find((name) => name !== checked) ??
    (behaved === checked ? null : behaved)
  );
}

/**
 * Harnesses whose MCP clients set their own user agent and have measured wire
 * rows: a generic HTTP library (`Python-urllib`, `node`, `Go-http-client`, …)
 * declaring one of them while matching no wire row contradicts the claim.
 */
const WIRE_MEASURED_HARNESSES: ReadonlySet<string> = new Set([
  'Antigravity',
  'Claude Code',
  'Codex',
  'OpenCode',
]);

const DESKTOP_BROWSER_UA_RE = /(?:Chrome|Firefox|Safari|Edg)\//iu;
const SEC_FETCH_HEADERS: ReadonlySet<string> = new Set([
  'sec-fetch-site',
  'sec-fetch-mode',
  'sec-fetch-dest',
]);

function hasSecFetch(step: ActorStep): boolean {
  if (step.actor.fetchMetadata !== null) return true;
  const names = step.actor.transport?.headerNames;
  if (names === undefined) return false;
  return names
    .split(',')
    .some((name) => SEC_FETCH_HEADERS.has(name.trim().toLowerCase()));
}

/**
 * Whether an edge step claiming a browser-based harness contradicts desktop
 * browser behaviour on the wire: legacy TLS / IP-literal SNI / ALPN=00 without
 * `Sec-Fetch-*`, or an edge request with captured headers that sent no
 * `Sec-Fetch-*` header at all.
 */
function browserHarnessEdgeContradicted(step: ActorStep): boolean {
  if (step.surface !== 'edge') return false;
  const ja4 = step.actor.network?.ja4 ?? null;
  let alpn = '';
  if (ja4 !== null && ja4.length >= 10) {
    const tlsVersion = ja4.slice(0, 3).toLowerCase();
    const sniIndicator = ja4.charAt(3).toLowerCase();
    alpn = ja4.slice(8, 10).toLowerCase();
    if (tlsVersion === 't10' || tlsVersion === 't11' || sniIndicator === 'i')
      return true;
  }
  // Any non-OPTIONS edge step (or an ALPN=00 OPTIONS step) with captured
  // headers that sent no Sec-Fetch-* contradicts a modern desktop browser.
  return (
    (step.method !== 'OPTIONS' || alpn === '00') &&
    step.actor.transport !== null &&
    !hasSecFetch(step)
  );
}

/**
 * Whether a step says if a browser took it: an edge step, whose missing
 * `Sec-Fetch-*` is itself a program's sign, one that recorded them, or one
 * whose page was seen driven by a person or by software. A backend span and
 * a page's own events never carry `Sec-Fetch-*`, and a page nobody could
 * judge says nothing, so neither clears a step that navigated.
 */
function canShowBrowser(step: ActorStep): boolean {
  return (
    step.surface === 'edge' ||
    step.actor.fetchMetadata !== null ||
    step.driver === 'person' ||
    step.driver === 'agent'
  );
}

/**
 * Hard behavioural contradiction for a declared-only harness:
 *
 * 1. An MCP `POST` declares the harness via `clientInfo` with no wire match,
 *    while every such call carries `curl`, a generic HTTP library (for
 *    wire-measured harnesses), or a stock desktop browser user agent.
 * 2. Every edge step declaring a browser-based harness UA contradicts desktop
 *    browser TLS JA4 or omits `Sec-Fetch-*` when headers were captured.
 * 3. Every step declaring a non-browser programmatic/CLI harness UA that
 *    says whether a browser took it behaves like an interactive one
 *    (`Sec-Fetch-Mode: navigate` + `Sec-Fetch-Dest: document`, or
 *    `driver === 'person'`). A step that records neither says nothing.
 *
 * Returns a plain label describing what the calls behaved like, or null when
 * no hard contradiction was observed.
 */
function declaredContradictionOf(
  name: string,
  steps: readonly ActorStep[],
  read: JourneyBehaviour,
): string | null {
  if (checkedName(name, steps)) return null;
  if (wireOf(read) === 'no_match') {
    const mcpClientSteps = steps.filter(
      (step) =>
        step.surface === 'mcp' &&
        step.method === 'POST' &&
        agentOfClient(step.actor.client)?.name === name,
    );
    if (mcpClientSteps.length > 0) {
      const contradictions = mcpClientSteps.map((step) => {
        const ua = step.actor.userAgent;
        if (agentOfUserAgent(ua, ['harness'])?.agent.name === name) return null;
        const library = agentOfUserAgent(ua, ['library'])?.agent.name ?? null;
        if (library === 'curl') return library;
        if (library !== null && WIRE_MEASURED_HARNESSES.has(name))
          return library;
        if (ua !== null && DESKTOP_BROWSER_UA_RE.test(ua))
          return 'a web browser';
        return null;
      });
      const first = contradictions[0] ?? null;
      if (first !== null && contradictions.every((item) => item !== null))
        return first;
    }
  }

  const uaDeclaring = steps.filter(
    (step) =>
      agentOfUserAgent(step.actor.userAgent, ['harness'])?.agent.name === name,
  );
  if (uaDeclaring.length === 0) return null;

  const nonUaDeclaring = steps.some(
    (step) =>
      agentOfCliAgent(step.cli?.agent ?? null)?.name === name ||
      agentOfClient(step.actor.client)?.name === name,
  );

  const browserEdgeSteps = uaDeclaring.filter(
    (step) =>
      step.surface === 'edge' &&
      step.actor.userAgent !== null &&
      DESKTOP_BROWSER_UA_RE.test(step.actor.userAgent),
  );
  if (
    browserEdgeSteps.length > 0 &&
    !nonUaDeclaring &&
    browserEdgeSteps.every(browserHarnessEdgeContradicted)
  )
    return 'a non-browser client';

  const programmaticSteps = uaDeclaring.filter(
    (step) =>
      step.actor.userAgent !== null &&
      !DESKTOP_BROWSER_UA_RE.test(step.actor.userAgent),
  );
  const observable = programmaticSteps.filter(canShowBrowser);
  if (
    observable.length > 0 &&
    programmaticSteps.length === uaDeclaring.length &&
    !nonUaDeclaring &&
    observable.every(
      (step) =>
        (step.actor.fetchMetadata?.mode === 'navigate' &&
          step.actor.fetchMetadata.dest === 'document') ||
        step.driver === 'person',
    )
  )
    return 'a web browser';

  return null;
}

/**
 * Which harness made the calls. A row names the HTTP library that wrote
 * them, measured on one product and one version, so it proves the library,
 * not the product: another client on that library would match it too. A
 * check outranks the wire, and the wire a declaration, where the declaration
 * is the row's own product or none; a client the list does not know that
 * matches a row is shown by its own name (its MCP client's, else its user
 * agent's), with the row beside it; a known
 * harness on the other side is a conflict, shown with both names and neither
 * marked as checked. A declared-only harness whose calls contradict its
 * category on the wire, TLS JA4, Fetch metadata or browser driver is also a
 * conflict. An assistant or a fetcher declared beside a harness is
 * no conflict: ChatGPT's connector running Codex is both OpenAI's. Two rows on
 * one journey are mixed, as are two harnesses declared and none observed; a
 * check beside two rows, one of them its own harness's, is mixed too, and a
 * conflict where neither is.
 */
function harnessOf(
  steps: readonly ActorStep[],
  read: JourneyBehaviour,
): JourneyHarness | null {
  const declared = declaredHarnesses(steps);
  const { named, conflict, mixed } = harnessShapes(declared, read);
  const behaved = read.harness?.name ?? null;
  const checked = checkedHarness(steps);
  if (checked !== null) {
    // The check's own harness among two rows: both made calls.
    if (read.mixed?.some((name) => name === checked) === true)
      return mixed(read.mixed, 'verified');
    const other = otherThan(checked, read);
    return other === null
      ? named(checked, 'verified')
      : conflict(checked, other, 'verified');
  }
  if (read.mixed !== null) return mixed(read.mixed, 'observed');
  if (behaved !== null) {
    const other = [...declared.keys()].find((name) => name !== behaved);
    if (other !== undefined) return conflict(other, behaved, 'observed');
    return observedHarness(steps, declared, read.harness, behaved, named);
  }
  const names = [...declared.keys()].sort();
  const [only] = names;
  if (only === undefined) return null;
  if (names.length === 1) {
    const contradiction = declaredContradictionOf(only, steps, read);
    return contradiction === null
      ? named(only, 'declared')
      : conflict(only, contradiction, 'observed');
  }
  return mixed(names, 'declared');
}

/** Prefer a behavioural verdict. A declaration needs one consistent name across proven steps. */
function modelOf(
  steps: readonly ActorStep[],
  read: JourneyBehaviour,
): JourneyIdentity['model'] {
  if (read.model !== null)
    return { name: read.model.name, basis: 'observed', p: read.model.p };
  let name: string | undefined;
  for (const step of steps) {
    const model = step.actor.model;
    if (model === undefined) continue;
    if (model === null || (name !== undefined && name !== model)) return null;
    name = model;
  }
  return name === undefined ? null : { name, basis: 'declared' };
}

/** The journey's identity from its proven steps and what the engine read of their wire. */
export function identityOf(
  steps: readonly ActorStep[],
  read: JourneyBehaviour,
  /**
   * Every step the journey holds, inference's too: whether it was signed in
   * reads them all, as the linker's crowded-address read of signed-in
   * journeys always has (`repository.ts`, `actor_signed_in`).
   */
  every: readonly ActorStep[],
): JourneyIdentity {
  return {
    actor: {
      ...actorOf(steps, (name) => checkedName(name, steps)),
      signedIn: signedInOf(every),
    },
    operator: operatorOfSteps(steps),
    harness: harnessOf(steps, read),
    model: modelOf(steps, read),
    wireReading: read.wire,
  };
}

/**
 * The harness an identity names, else its agent; null where it names neither.
 * Two harnesses (mixed or in conflict) name nobody, and an empty name is none.
 */
export function namedAgentOf({
  actor,
  harness,
}: JourneyIdentity): { name: string; basis: JourneyActorBasis } | null {
  if (harness === null && actor.kind !== 'agent') return null;
  const { name, basis } = harness ?? actor;
  return name === null || name === '' || basis === null
    ? null
    : { name, basis };
}

/** The harness the journeys list shows: the one the page shows, or none. */
export function listHarnessOf(identity: JourneyIdentity): string | null {
  const { harness } = identity;
  return harness?.state === 'named' ? harness.name : null;
}
