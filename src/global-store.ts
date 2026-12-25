import { lstat, realpath } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { resolveStorageRoot, ensurePrivateDirectory } from "./config.js";
import { CanonicalTransactionStore } from "./canonical-transaction-store.js";
import { AdminPlaneService } from "./admin-plane-service.js";
import {
  AlwaysReturnChangeSchema,
  ALWAYS_RETURN_LIMIT,
  ALWAYS_RETURN_PATH,
  GLOBAL_STORE_ID,
  latestAlwaysReturn,
  type AlwaysReturnActor,
  type AlwaysReturnResult,
} from "./global-always-return.js";
import { createDomainId } from "./ids.js";
import { KnowledgeIdSchema } from "./domain-schemas.js";

export type StoreReference =
  | { kind: "repository"; repoId: string; absolutePath: string }
  | { kind: "global"; repoId: typeof GLOBAL_STORE_ID; absolutePath: string };

/** A store path that is not a real directory exactly where the layout puts it. */
export class StoreDirectoryUnsafeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StoreDirectoryUnsafeError";
  }
}

/** Read-only: is the storage root a real directory? A missing one reads as false. */
export async function inspectStorageRoot(
  storageRoot: string,
): Promise<boolean> {
  try {
    if (!(await lstat(resolve(storageRoot))).isDirectory())
      throw new StoreDirectoryUnsafeError(
        "Storage root must be a real directory",
      );
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/**
 * Read-only: is `<storageRoot>/<relativePath>` a real directory at exactly
 * that path, with no symbolic link anywhere below the storage root and none
 * among its canonical entries? A missing store reads as false; an unsafe one
 * throws StoreDirectoryUnsafeError. It never creates or changes anything.
 */
export async function inspectStoreDirectory(
  storageRoot: string,
  relativePath: string,
  label: string,
): Promise<boolean> {
  try {
    const root = resolve(storageRoot);
    if (!(await inspectStorageRoot(root))) return false;
    const parent = await realpath(root);
    const expected = join(parent, relativePath);
    const path = join(root, relativePath);
    if ((await lstat(path)).isSymbolicLink())
      throw new StoreDirectoryUnsafeError(
        `${label} must be directly inside the storage root, not a symbolic link`,
      );
    const actual = await realpath(path);
    if (actual !== expected || !actual.startsWith(parent + sep))
      throw new StoreDirectoryUnsafeError(
        `${label} must be directly inside the storage root`,
      );
    if (!(await lstat(actual)).isDirectory())
      throw new StoreDirectoryUnsafeError(`${label} must be a real directory`);
    for (const child of [
      "knowledge",
      "events",
      "transactions",
      "index.sqlite",
      "index.sqlite-wal",
      "index.sqlite-shm",
    ]) {
      const info = await lstat(join(actual, child)).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return undefined;
          throw error;
        },
      );
      if (info?.isSymbolicLink())
        throw new StoreDirectoryUnsafeError(
          `${label} entries must not be symbolic links`,
        );
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export function openStore(ref: StoreReference) {
  return new CanonicalTransactionStore(ref.absolutePath, {
    global: ref.kind === "global",
  });
}

export class GlobalStore {
  readonly reference: Extract<StoreReference, { kind: "global" }>;
  private transactionStore?: CanonicalTransactionStore;
  get store(): CanonicalTransactionStore {
    this.transactionStore ??= openStore(this.reference);
    return this.transactionStore;
  }
  constructor(private readonly storageRoot: string) {
    this.reference = Object.freeze({
      kind: "global",
      repoId: GLOBAL_STORE_ID,
      absolutePath: resolve(storageRoot, "global"),
    } as const);
  }

  /** Read-only: is `global` a real directory (no symlinks) inside the root? */
  async exists(): Promise<boolean> {
    return inspectStoreDirectory(this.storageRoot, "global", "Global store");
  }

  async initialize() {
    // The broad-directory guard belongs to writes, which change permissions.
    resolveStorageRoot(this.storageRoot);
    const path = this.reference.absolutePath;
    await ensurePrivateDirectory(dirname(path));
    await this.exists();
    await ensurePrivateDirectory(path);
    for (const dir of ["knowledge", "events"])
      await ensurePrivateDirectory(join(path, dir));
  }

  async addActive(input: Parameters<AdminPlaneService["addActive"]>[0]) {
    await this.initialize();
    return new AdminPlaneService({
      repo: GLOBAL_STORE_ID,
      repoId: GLOBAL_STORE_ID,
      repository: this.store,
    }).addActive(input);
  }
  async reindex() {
    await this.initialize();
    const snapshot = await this.store.reindex();
    return {
      store_id: GLOBAL_STORE_ID,
      knowledge_count: snapshot.domain.knowledge.length,
      canonical_digest: snapshot.canonicalDigest,
    };
  }
  async readRules(task?: string) {
    return (await this.exists()) ? this.store.readGlobalRules(task) : undefined;
  }
  /** Every reservation, with its rule's status so a stale one can be freed. */
  async listAlwaysReturn() {
    if (!(await this.exists())) return [];
    const { records, domain } = await this.store.readSnapshot();
    const statuses = new Map(
      domain.knowledge.map((knowledge) => [knowledge.id, knowledge.status]),
    );
    return [...latestAlwaysReturn(records).values()].map((setting) => ({
      ...setting,
      status: statuses.get(setting.knowledge_id) ?? ("missing" as const),
    }));
  }
  async setAlwaysReturn(
    id: string,
    enabled: boolean,
    actor: AlwaysReturnActor,
  ): Promise<AlwaysReturnResult> {
    KnowledgeIdSchema.parse(id);
    if (!(await this.exists()))
      return {
        knowledge_id: id,
        state: "rejected",
        reason: "not_global",
        always_return: false,
        always_return_count: 0,
        reserved_count: 0,
      };
    return this.store.runLockedMutation<AlwaysReturnResult>((snapshot) => {
      const knowledge = snapshot.domain.knowledge.find(
        (k) => k.id === id && k.repoId === GLOBAL_STORE_ID,
      );
      const configured = latestAlwaysReturn(snapshot.records);
      const activeCount = snapshot.domain.knowledge.filter(
        (k) =>
          k.repoId === GLOBAL_STORE_ID &&
          k.status === "active" &&
          configured.has(k.id),
      ).length;
      const current = configured.get(id);
      const isActive = knowledge?.status === "active";
      const result = {
        knowledge_id: id,
        always_return: !!current && isActive,
        always_return_count: activeCount,
        reserved_count: configured.size,
        ...(current ? { set_by: current.actor } : {}),
      };
      const reject = (reason: NonNullable<AlwaysReturnResult["reason"]>) => ({
        transaction: null,
        value: { ...result, state: "rejected" as const, reason },
      });
      const removingCliReservation =
        !enabled && !!current && actor.actor === "cli";
      if (!knowledge && !removingCliReservation) return reject("not_global");
      if (!isActive && !removingCliReservation) return reject("not_active");
      if (!enabled && actor.actor === "mcp" && current?.actor === "cli")
        return reject("set_by_cli");
      if (enabled && !current && configured.size >= ALWAYS_RETURN_LIMIT)
        return reject("limit_reached");
      if (enabled === !!current)
        return { transaction: null, value: { ...result, state: "unchanged" } };
      const recordedAt = new Date().toISOString();
      const transactionId = createDomainId("transaction");
      const eventId = createDomainId("event");
      return {
        transaction: {
          createdAt: recordedAt,
          transactionId,
          fileWrites: [],
          appendRecords: [
            {
              targetPath: ALWAYS_RETURN_PATH,
              record: {
                schema_version: 1,
                record_id: eventId,
                record_type: "GlobalAlwaysReturnChanged",
                recorded_at: recordedAt,
                transaction_id: transactionId,
                payload: AlwaysReturnChangeSchema.parse({
                  event_id: eventId,
                  knowledge_id: id,
                  enabled,
                  ...actor,
                  recorded_at: recordedAt,
                }),
              },
            },
          ],
        },
        value: {
          knowledge_id: id,
          state: "changed",
          always_return: enabled,
          always_return_count: activeCount + (enabled ? 1 : isActive ? -1 : 0),
          reserved_count: configured.size + (enabled ? 1 : -1),
          ...(enabled ? { set_by: actor.actor } : {}),
        },
      };
    });
  }
}
