import type {
  CanonicalProjectionSnapshot,
  CanonicalTransactionStore,
} from "../../src/experimental.js";

type Domain = CanonicalProjectionSnapshot["domain"];
export type DomainChange = (domain: Domain) => Partial<Domain>;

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
    runLockedKnowledgeSearchMutation: async (requests, planner) => {
      const result = await store.runLockedKnowledgeSearchMutation(
        requests,
        (view) =>
          planner({
            ...view,
            snapshot: changed(view.snapshot, changes.onSearch),
          }),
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
