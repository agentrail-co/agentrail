import { lru } from 'tiny-lru';

/**
 * How a sign-in server reads the key sets its clients publish (`jwks_uri`):
 * each address at most once a minute, or ten seconds after a failure,
 * whichever client names it; up to 64 KB; without following a redirect; one
 * read shared by the requests that wait for it. There is no budget per host,
 * since one host's key set serves all of an app's users. One memory per
 * process.
 */

/** As long as the library itself holds a key set it read. */
const ANSWER_MS = 60_000;
/** Short, so a key set that fails for a moment does not keep its app out. */
const FAILURE_MS = 10_000;
/** A key set of a few keys is under 2 KB. */
const MAX_BYTES = 64 * 1024;
const REMEMBERED_ADDRESSES = 500;

interface Answer {
  readonly status: number;
  readonly headers: Headers;
  /** Null for a status other than 200, which is all the library reads then. */
  readonly body: Uint8Array<ArrayBuffer> | null;
}

interface Asked {
  /** When this address may be asked again. */
  until: number;
  readonly answer: Promise<Answer>;
}

export class KeySetTooLargeError extends Error {
  override readonly name = 'KeySetTooLargeError';
  constructor() {
    super(`A client's key set is larger than ${String(MAX_BYTES)} bytes`);
  }
}

/** The library's `fetch` option, over `options.fetch` or Node's own. */
export function createKeySetFetch(options: {
  readonly now: () => number;
  readonly fetch?: typeof fetch | undefined;
}): typeof fetch {
  const send = options.fetch ?? fetch;
  const remembered = lru<Asked>(REMEMBERED_ADDRESSES);

  async function read(url: string, init: RequestInit): Promise<Answer> {
    // The keys are the ones at the address the client named, nowhere else.
    // The library's own settings go with it: a dispatcher that refuses private
    // addresses, and a signal that ends the read after 2.5 seconds.
    const response = await send(url, { ...init, redirect: 'error' });
    const headers = new Headers();
    if (response.status !== 200) {
      await response.body?.cancel();
      return { status: response.status, headers, body: null };
    }
    const sent: AsyncIterable<Uint8Array> | [] = response.body ?? [];
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of sent) {
      size += chunk.length;
      if (size > MAX_BYTES) throw new KeySetTooLargeError();
      chunks.push(chunk);
    }
    // What the library reads the key set's freshness from.
    for (const name of ['cache-control', 'expires']) {
      const value = response.headers.get(name);
      if (value !== null) headers.set(name, value);
    }
    return {
      status: response.status,
      headers,
      body: new Uint8Array(Buffer.concat(chunks)),
    };
  }

  function ask(url: string, init: RequestInit): Asked {
    const settle = async () => {
      let keep = FAILURE_MS;
      try {
        const answer = await read(url, init);
        if (answer.status === 200) keep = ANSWER_MS;
        return answer;
      } finally {
        asked.until = options.now() + keep;
      }
    };
    // Requests that come while it is being read wait for the same answer.
    const asked: Asked = { until: Infinity, answer: settle() };
    return asked;
  }

  return async (input, init = {}) => {
    // A client's metadata document: the library reads those without following
    // a redirect, and keeps its own memory and budget of them.
    if (init.redirect === 'manual') return send(input, init);
    const url = input instanceof Request ? input.url : String(input);
    let asked = remembered.get(url);
    if (asked === undefined || asked.until <= options.now()) {
      asked = ask(url, init);
      remembered.set(url, asked);
    }
    const { status, headers, body } = await asked.answer;
    return new Response(body, { status, headers });
  };
}
