import {
  buildDomainProjectionSnapshot,
  type CanonicalProjectionSnapshot,
  type CanonicalTransactionStore,
  type DistillJob,
} from "../../src/experimental.js";

type Domain = CanonicalProjectionSnapshot["domain"];
export type DomainChange = (domain: Domain) => Partial<Domain>;

/** A snapshot without canonical files, holding only the given domain state. */
export function snapshotHolding(
  domain: Partial<Domain> = {},
): CanonicalProjectionSnapshot {
  return {
    canonicalDigest: "digest",
    checkpointTransactionId: null,
    domain: { ...buildDomainProjectionSnapshot([], []), ...domain },
    knowledge: [],
    records: [],
  };
}

export function changeJob(change: Partial<DistillJob>): DomainChange {
  return ({ distillJobs }) => ({
    distillJobs: distillJobs.map((job) => ({ ...job, ...change })),
  });
}

/**
 * A store whose locked reads see a changed domain, for states that a caller
 * can only meet when another process wrote between two of its steps.
 */
export function storeSeeing(
  store: CanonicalTransactionStore,
  changes: {
    /** Runs once a locked search has released its lock. */
    readonly afterSearch?: () => void;
    readonly onMutation?: DomainChange;
    readonly onRead?: DomainChange;
    readonly onSearch?: DomainChange;
  },
): CanonicalTransactionStore {
  const overrides: Pick<
    CanonicalTransactionStore,
    "readSnapshot" | "runLockedKnowledgeSearchMutation" | "runLockedMutation"
  > = {
    readSnapshot: async () =>
      changed(await store.readSnapshot(), changes.onRead),
    runLockedKnowledgeSearchMutation: async (requests, planner, ...options) => {
      const result = await store.runLockedKnowledgeSearchMutation(
        requests,
        (view, ...rest) =>
          planner(
            { ...view, snapshot: changed(view.snapshot, changes.onSearch) },
            ...rest,
          ),
        ...options,
      );
      changes.afterSearch?.();
      return result;
    },
    runLockedMutation: (planner) =>
      store.runLockedMutation((snapshot) =>
        planner(changed(snapshot, changes.onMutation)),
      ),
  };
  return Object.assign(
    Object.create(store) as CanonicalTransactionStore,
    overrides,
  );
}

function changed(
  snapshot: CanonicalProjectionSnapshot,
  change: DomainChange | undefined,
): CanonicalProjectionSnapshot {
  if (change === undefined) return snapshot;
  const { domain } = snapshot;
  return { ...snapshot, domain: { ...domain, ...change(domain) } };
}
