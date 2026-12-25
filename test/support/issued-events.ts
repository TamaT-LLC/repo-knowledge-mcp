import type { CanonicalProjectionSnapshot } from "../../src/sqlite-projection.js";

/**
 * The event records one transaction appended, in the order their IDs were
 * issued: `createDomainId` never issues a lower ULID than before.
 */
export function eventsInIssueOrder(
  records: CanonicalProjectionSnapshot["records"],
  transactionId: string,
) {
  return records
    .map(({ record }) => record)
    .filter(
      (record) =>
        record.transaction_id === transactionId &&
        record.record_id.startsWith("evt_"),
    )
    .sort((left, right) => (left.record_id < right.record_id ? -1 : 1));
}
