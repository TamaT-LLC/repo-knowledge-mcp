/** Bad command line input: an unknown flag, a missing value, a bad mix. */
export class UsageError extends Error {}

export interface CommandOptions<Value extends string, Switch extends string> {
  readonly has: (name: Switch) => boolean;
  readonly value: (name: Value) => string | undefined;
}

/** Reads `--flag value` pairs and bare switches; a repeated flag's last wins. */
export function readCommandOptions<
  const Value extends string,
  const Switch extends string,
>(
  argv: readonly string[],
  known: {
    readonly switches: readonly Switch[];
    readonly values: readonly Value[];
  },
): CommandOptions<Value, Switch> {
  const values = new Map<Value, string>();
  const switches = new Set<Switch>();
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!;
    const bare = known.switches.find((name) => name === argument);
    const valued = known.values.find((name) => name === argument);
    if (bare !== undefined) {
      switches.add(bare);
    } else if (valued !== undefined) {
      values.set(valued, requireValue(argv, index, argument));
      index += 1;
    } else {
      throw new UsageError(`unknown argument ${argument}`);
    }
  }
  return {
    has: (name) => switches.has(name),
    value: (name) => values.get(name),
  };
}

function requireValue(
  argv: readonly string[],
  index: number,
  argument: string,
): string {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new UsageError(`${argument} requires a value`);
  }
  return value;
}
