/** Freezes a JSON value and everything it contains, in place. */
export function deepFreezeJson<T>(value: T): T {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) {
    return value;
  }
  for (const item of Object.values(value)) deepFreezeJson(item);
  Object.freeze(value);
  return value;
}
