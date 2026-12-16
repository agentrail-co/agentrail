#!/usr/bin/env node
// `agentrail check` loads only the check: never the session, telemetry or
// update-check code the signed-in commands load, so it contacts nothing but
// the site it scans. Every other command loads the full program.
const argv = process.argv.slice(2);

/** Node leaves `isTTY` undefined, not false, on a stream that is no terminal. */
const terminal = (stream: { readonly isTTY?: boolean }): boolean =>
  stream.isTTY ?? false;

const streams = {
  stdout: {
    write: (text: string) => process.stdout.write(text),
    isTTY: terminal(process.stdout),
  },
  stderr: {
    write: (text: string) => process.stderr.write(text),
    isTTY: terminal(process.stderr),
  },
};

if (argv[0] === 'check') {
  const { runCheck } = await import('./commands/check.js');
  process.exitCode = await runCheck(
    { env: process.env, ...streams },
    argv.slice(1),
  );
} else if (argv[0] === 'explain') {
  // Offline catalog lookup: like check, it loads none of the signed-in
  // commands' session, telemetry or update-check code.
  const { runExplain } = await import('./commands/explain.js');
  process.exitCode = runExplain(streams, argv.slice(1));
} else {
  const [{ run }, { processRuntime }] = await Promise.all([
    import('./program.js'),
    import('./runtime.js'),
  ]);
  process.exitCode = await run(processRuntime(), argv);
}
