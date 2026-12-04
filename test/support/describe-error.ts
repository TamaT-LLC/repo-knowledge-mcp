import { z } from "zod";

/**
 * What a caller can tell apart in a thrown value, for comparing the compiled
 * and the runtime parser: a ZodError by its issues, another Error by its name,
 * message and cause (described the same way), anything else as it is. Stacks
 * are left out, since the two parsers throw from different code; a cause that
 * loops back to an error already described becomes "[Circular]".
 */
export function describeError(
  error: unknown,
  seen: Set<Error> = new Set(),
): unknown {
  if (error instanceof z.ZodError) return error.issues;
  if (!(error instanceof Error)) return error;
  if (seen.has(error)) return "[Circular]";
  seen.add(error);
  return {
    cause: describeError(error.cause, seen),
    message: error.message,
    name: error.name,
  };
}
