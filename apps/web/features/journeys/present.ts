import type {
  Journey,
  JourneyActor,
  JourneyActorBasis,
  JourneyInspection,
} from '@agentrail/contracts';
import { journeysCopy as copy } from './copy';

export function actorName(actor: JourneyActor) {
  return (
    actor.name ??
    (actor.kind === 'agent' ? copy.unnamedAgent : copy.actor(actor.kind))
  );
}

// Whether a journey says who walked it: by name, or as a person, an agent or a
// crawler no one named.
export function isIdentified(actor: JourneyActor) {
  return actor.name !== null || actor.kind !== 'unknown';
}

// How many steps who walked it covers, where not all: only those proven to the
// journey's anchor. Nothing where no one is identified, or where an API from
// before the attribution did not say.
export function namedSteps({
  journey,
  attribution,
}: Pick<JourneyInspection, 'journey' | 'attribution'>): string | null {
  if (
    attribution === undefined ||
    !isIdentified(journey.actor) ||
    attribution.steps === journey.steps
  )
    return null;
  return copy.onSteps(attribution.steps, journey.steps);
}

export type SeenAgent = { name: string; again: boolean; steps: number };

// The agents named only on steps not proven to its anchor, inferred or
// ambiguous, each name once whatever it is known by, the most steps first.
// `again` where the journey itself goes by it.
export function othersSeen({
  journey,
  attribution,
}: Pick<JourneyInspection, 'journey' | 'attribution'>): SeenAgent[] {
  const steps = new Map<string, number>();
  for (const other of attribution?.otherAgents ?? [])
    steps.set(other.name, (steps.get(other.name) ?? 0) + other.steps);
  return [...steps]
    .map(([name, count]) => ({
      name,
      again: name === journey.actor.name || name === journey.harness,
      steps: count,
    }))
    .sort((a, b) => b.steps - a.steps);
}

// The page or call the journey started on, as the list shows it.
export function entryText(entry: Journey['entry']) {
  if (entry.http === null) return copy.kindLabel(entry.kind, entry.surface);
  return `${entry.http.host}${entry.http.path}`;
}

type Behaviour = NonNullable<JourneyInspection['behaviour']>;

// What the wire said beside a named harness: the library a row knows, that
// the name was declared too, or, where only its own word names it, that no
// call could be compared.
function namedWire(
  state: NonNullable<Behaviour['harnessState']>,
  basis: JourneyActorBasis,
) {
  if (state.wire === undefined) return null;
  if (state.row != null && state.row.name !== state.names[0])
    return copy.harnessLibrary(state.row.name, state.row.measuredOn);
  if (state.wire === 'not_read')
    return basis === 'declared' ? copy.harnessNotRead : null;
  return state.alsoDeclared === true ? copy.harnessAlsoDeclared : null;
}

// Why its calls' headers named a harness, or named none. Two rows say so in
// the harness's own line.
function readingLine(reading: Behaviour['wireReading']) {
  if (reading == null) return null;
  const { state, read, matched, harness } = reading;
  if (state === 'not_read') return copy.wireNotRead;
  if (state === 'no_match') return copy.wireNoMatch(read);
  if (state === 'mixed' || harness === null) return null;
  return state === 'outnumbered'
    ? copy.wireOutnumbered(matched, read, harness)
    : copy.wireMatched(matched, read, harness);
}

// One line of what the wire said under the harness: beside a named one, what
// it said of that name, else why the headers named it; where none is known,
// why the headers named none. A check's name needs no wire to stand on, and
// two harnesses or a conflict say theirs in their own line.
function wireLine(behaviour: JourneyInspection['behaviour']) {
  if (behaviour === null) return null;
  const state = behaviour.harnessState ?? null;
  const { harness } = behaviour;
  if (state !== null && state.state !== 'named') return null;
  const said =
    state === null || harness === null ? null : namedWire(state, harness.basis);
  if (said !== null || harness?.basis === 'verified') return said;
  return readingLine(behaviour.wireReading);
}

// Whether a declared harness had readable MCP calls that did not confirm it
// on the wire (none matched a row, or matching calls were outnumbered).
function isWireUnconfirmed(behaviour: JourneyInspection['behaviour']): boolean {
  if (behaviour === null || behaviour.harness?.basis !== 'declared')
    return false;
  const state = behaviour.harnessState ?? null;
  if (state !== null && state.state !== 'named') return false;
  return (
    state?.wire === 'no_match' ||
    behaviour.wireReading?.state === 'no_match' ||
    behaviour.wireReading?.state === 'outnumbered'
  );
}

// Who built the agent, for the journey's header. Nothing read and nothing
// known are different things: one predates reading it, the other looked. Two
// harnesses on one journey are a state of their own, never one of the two.
export function whoBuilt(behaviour: JourneyInspection['behaviour']) {
  const state = behaviour?.harnessState ?? null;
  const operator = behaviour?.operator ?? null;
  return {
    harness: behaviour?.harness ?? null,
    // The version its steps gave the harness, or that they gave several.
    version:
      state === null || state.state !== 'named' || state.versions.length === 0
        ? null
        : state.versions.length === 1
          ? copy.harnessVersion(state.versions[0] ?? '')
          : copy.harnessVersions(state.versions),
    mixed: state?.state === 'mixed' ? copy.harnessMixed(state.names) : null,
    wire: wireLine(behaviour),
    wireUnconfirmed: isWireUnconfirmed(behaviour),
    operator:
      operator === null
        ? null
        : {
            name: operator.name ?? copy.operatorUnnamed,
            how: copy.operatorVia(operator.via, operator.category),
          },
    model: behaviour?.model ?? null,
    missing:
      behaviour === null ? copy.behaviourNotRead : copy.behaviourNotKnown,
    disagreement:
      behaviour?.disagreement == null
        ? null
        : copy.disagreement(
            behaviour.disagreement.declared,
            behaviour.disagreement.behaved,
          ),
  };
}
