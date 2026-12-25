import type { CanonicalProjectionSnapshot } from "./sqlite-projection.js";

/** The first ID that names nothing a new knowledge document may link to. */
export function findUnavailableRelatedId(
  snapshot: CanonicalProjectionSnapshot,
  repoId: string,
  relatedIds: readonly string[],
): string | undefined {
  return relatedIds.find((relatedId) => {
    const related = snapshot.domain.knowledge.find(
      (item) => item.id === relatedId && item.repoId === repoId,
    );
    return (
      related === undefined ||
      related.status === "deprecated" ||
      related.status === "rejected"
    );
  });
}
