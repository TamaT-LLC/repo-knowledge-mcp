/** The string `code` of a thrown value, or undefined when it carries none. */
export function errorCodeOf(error: unknown): string | undefined {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
    ? error.code
    : undefined;
}

/** Whether a thrown value carries one of `codes`, such as `ENOENT`. */
export function hasErrorCode(
  error: unknown,
  ...codes: readonly [string, ...string[]]
): boolean {
  const code = errorCodeOf(error);
  return code !== undefined && codes.includes(code);
}
