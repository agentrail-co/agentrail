/**
 * Whether `NO_COLOR` asks for no ANSI color: present and not an empty
 * string, per https://no-color.org/.
 */
export function noColorEnv(
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  const value = env.NO_COLOR;
  return value !== undefined && value !== '';
}

/** Color is on only for a terminal, without `--no-color` or `NO_COLOR`. */
export function colorEnabled(
  env: Readonly<Record<string, string | undefined>>,
  noColorFlag: boolean,
  isTTY: boolean,
): boolean {
  return isTTY && !noColorFlag && !noColorEnv(env);
}
