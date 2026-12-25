// Files shared by scripts/benchmark-zod-compile.mjs and its helpers; see that
// file. They live at a fixed place in the checkout rather than a path passed
// in, so two runs at once in one checkout would overwrite each other.
import { fileURLToPath } from "node:url";

export const WORK = fileURLToPath(
  new URL("../node_modules/.cache/benchmark-zod-compile/", import.meta.url),
);
/** One JSON line per mark per test file. */
export const MARKS = `${WORK}marks.jsonl`;
/** Valid inputs of the payload schemas, which the reduceDomainRecords stage reuses. */
export const PAYLOADS = {
  CommentObservationSchema: `${WORK}CommentObservationSchema.jsonl`,
  PullRequestObservationSchema: `${WORK}PullRequestObservationSchema.jsonl`,
  PullRequestSnapshotSchema: `${WORK}PullRequestSnapshotSchema.jsonl`,
  ThreadObservationSchema: `${WORK}ThreadObservationSchema.jsonl`,
};
