import { dirname, isAbsolute } from "node:path";

import {
  executeBufferedCommand,
  type BufferedCommandExecutor,
} from "./buffered-command.js";
import {
  emptyRouteCache,
  type RouteCacheEntry,
  type RouteCacheFile,
} from "./conversation-checkpoint-store.js";
import {
  projectPathMatchKey,
  projectPathPrefixes,
} from "./conversation-paths.js";
import { isDirectory } from "./durable-fs.js";
import {
  ExecaGitRemoteReader,
  GitRemoteError,
  parseGitHubRemoteUrl,
} from "./git-remote.js";
import type { ResolvedRepository } from "./repository-registry.js";

export type ConversationProjectKind = RouteCacheEntry["kind"];

export interface ResolvedConversationProject {
  readonly kind: ConversationProjectKind;
  readonly name_with_owner: string | null;
  readonly repo_id: string | null;
}

/** Local git only: `remote get-url` and `rev-parse`, never the network. */
export interface ConversationGitReader {
  /** The repository's main working tree for a (linked) worktree, or null. */
  readMainWorktree(path: string): Promise<string | null>;
  /**
   * `owner/name` of origin on GitHub, or null when git answered that there
   * is none. Throws when git could not answer (not run, timed out).
   */
  readOriginName(path: string): Promise<string | null>;
}

const GIT_TIMEOUT_MS = 5_000;
const GIT_MAX_BUFFER_BYTES = 64 * 1024;

export function createConversationGitReader(
  executor: BufferedCommandExecutor = executeBufferedCommand,
): ConversationGitReader {
  const remotes = new ExecaGitRemoteReader({ executor });
  return {
    async readMainWorktree(path) {
      const result = await executor({
        args: [
          "-C",
          path,
          "rev-parse",
          "--path-format=absolute",
          "--git-common-dir",
        ],
        executable: "git",
        maxBuffer: GIT_MAX_BUFFER_BYTES,
        shell: false,
        timeout: GIT_TIMEOUT_MS,
      }).catch(() => null);
      const commonDir = result?.failed === false ? result.stdout.trim() : "";
      // A worktree's common dir is the main repository's `.git`.
      return commonDir.endsWith("/.git") ? dirname(commonDir) : null;
    },
    async readOriginName(path) {
      try {
        return parseGitHubRemoteUrl(await remotes.readOrigin(path));
      } catch (error) {
        // Not knowing is not "no origin": the caller keeps the cwd pending.
        if (error instanceof GitRemoteError && gitAnswered(error)) {
          return null;
        }
        throw error;
      }
    },
  };
}

/**
 * Whether git answered about origin: no such remote (exit 2), not a git
 * repository, an empty URL, or a URL that is not GitHub's. Anything else
 * (not run, killed, timed out, dubious ownership, a permission error, or a
 * message in another locale) is not knowing, which keeps the cwd pending
 * instead of calling it repository-less.
 */
function gitAnswered(error: GitRemoteError): boolean {
  if (error.code === "GIT_REMOTE_INVALID") return true;
  if (error.code !== "GIT_REMOTE_UNAVAILABLE") return false;
  const { exitCode, stderr } = error.details;
  // Without stderr git ran and printed an empty URL.
  if (stderr === undefined) return true;
  if (exitCode === 2) return true;
  // Git's own message leads; a path quoted later (a dubious-ownership
  // message about `/x/not a git repository`) must not read as the answer.
  return exitCode === 128 && NOT_A_REPOSITORY.test(stderr.trimStart());
}

const NOT_A_REPOSITORY = /^fatal: not a git repository\b/u;

/** `.claude/worktrees/<name>` belongs to the repository above it. */
const CLAUDE_WORKTREE = /^(.+?)\/\.claude\/worktrees\/[^/]+(?:\/.*)?$/u;

export interface ConversationProjectResolverOptions {
  readonly cache: RouteCacheFile | null;
  readonly clock: () => Date;
  readonly git: ConversationGitReader;
  readonly repositories: readonly ResolvedRepository[];
  readonly workspaceMappings: Readonly<Record<string, string>>;
}

/**
 * Resolves a session cwd to a project without the network, `gh`,
 * `defaultRepo`, or the MCP workspace-root check (design: 5): worktree
 * normalization, origin against the registry, the longest
 * `workspaceMappings` prefix, then the route cache. A cwd that no longer
 * exists and none of these resolve is `unresolved`, never `no_repository`:
 * it could have belonged to a repository whose transmission is refused.
 */
export class ConversationProjectResolver {
  readonly #options: ConversationProjectResolverOptions;
  readonly #cache: RouteCacheFile;
  readonly #held = new Set<string>();
  readonly #memo = new Map<string, Promise<ResolvedConversationProject>>();

  constructor(options: ConversationProjectResolverOptions) {
    this.#options = options;
    this.#cache = structuredClone(options.cache ?? emptyRouteCache());
  }

  /** The route cache with this run's resolutions, but for the held cwds. */
  get cache(): RouteCacheFile {
    const original = this.#options.cache?.entries ?? {};
    const entries = Object.entries(this.#cache.entries).map(
      ([cwd, entry]) =>
        [cwd, this.#held.has(cwd) ? original[cwd]! : entry] as const,
    );
    return { ...this.#cache, entries: Object.fromEntries(entries) };
  }

  /**
   * Keeps cached cwds pending in the cache even when a turn of this run
   * resolves them: their stored utterances are still to be relabelled.
   */
  holdPending(cwds: readonly string[]): void {
    for (const cwd of cwds) this.#held.add(cwd);
  }

  /** Cached cwds whose kind a later ingest may still change. */
  pendingCwds(): string[] {
    return Object.entries(this.#cache.entries)
      .filter(
        ([, entry]) =>
          entry.kind === "unresolved" || entry.kind === "unregistered",
      )
      .map(([cwd]) => cwd);
  }

  /**
   * A pending cwd once more. `unregistered` only changes when the repository
   * is registered, so its cached name is read against today's registry
   * without git; `unresolved` is resolved afresh.
   */
  reresolve(cwd: string): Promise<ResolvedConversationProject> {
    const entry = this.#cache.entries[cwd];
    if (entry?.kind !== "unregistered" || entry.name_with_owner === null) {
      return this.resolve(cwd);
    }
    const resolved = this.#classify(entry.name_with_owner);
    if (resolved.kind !== entry.kind) this.#remember(cwd, resolved);
    return Promise.resolve(resolved);
  }

  resolve(cwd: string | null): Promise<ResolvedConversationProject> {
    // A relative cwd names no place: held per utterance, never thrown.
    if (cwd === null || !isAbsolute(cwd)) return Promise.resolve(UNRESOLVED);
    let resolved = this.#memo.get(cwd);
    if (resolved === undefined) {
      resolved = this.#resolve(cwd);
      this.#memo.set(cwd, resolved);
    }
    return resolved;
  }

  async #resolve(cwd: string): Promise<ResolvedConversationProject> {
    let fromGit: ResolvedConversationProject | null;
    try {
      fromGit = await this.#fromGit(cwd);
    } catch {
      // git could not answer: retried on a later run, never no_repository.
      const resolved =
        this.#fromMappings(cwd) ?? this.#fromCache(cwd) ?? UNRESOLVED;
      this.#remember(cwd, resolved);
      return resolved;
    }
    const resolved =
      fromGit ??
      this.#fromMappings(cwd) ??
      this.#fromCache(cwd) ??
      ((await isDirectory(cwd)) ? NO_REPOSITORY : UNRESOLVED);
    this.#remember(cwd, resolved);
    return resolved;
  }

  #remember(cwd: string, resolved: ResolvedConversationProject): void {
    this.#cache.entries[cwd] = {
      kind: resolved.kind,
      name_with_owner: resolved.name_with_owner,
      resolved_at: this.#options.clock().toISOString(),
    };
  }

  /** Origin of the cwd, or of the repository its deleted worktree was in. */
  async #fromGit(cwd: string): Promise<ResolvedConversationProject | null> {
    const candidates = [cwd, CLAUDE_WORKTREE.exec(cwd)?.[1]].filter(
      (path): path is string => path !== undefined,
    );
    for (const path of candidates) {
      if (!(await isDirectory(path))) continue;
      const main = (await this.#options.git.readMainWorktree(path)) ?? path;
      const name = await this.#options.git.readOriginName(main);
      if (name !== null) return this.#classify(name);
      // An existing directory with no GitHub origin stops the search.
      return null;
    }
    return null;
  }

  #fromMappings(cwd: string): ResolvedConversationProject | null {
    let prefixes: Set<string>;
    try {
      prefixes = new Set(projectPathPrefixes(cwd));
    } catch {
      return null;
    }
    let best: { readonly length: number; readonly name: string } | null = null;
    for (const [root, name] of Object.entries(
      this.#options.workspaceMappings,
    )) {
      let key: string;
      try {
        key = projectPathMatchKey(root);
      } catch {
        continue;
      }
      if (prefixes.has(key) && (best === null || key.length > best.length)) {
        best = { length: key.length, name };
      }
    }
    return best === null ? null : this.#classify(best.name);
  }

  #fromCache(cwd: string): ResolvedConversationProject | null {
    const entry = this.#options.cache?.entries[cwd];
    // A cached no_repository named no repository to re-check: a cwd gone
    // since is held as unresolved (M4-AC-048), never assumed repo-less.
    if (entry?.name_with_owner == null) return null;
    // Registered since: re-read against today's registry.
    return this.#classify(entry.name_with_owner);
  }

  /**
   * GitHub names are case-insensitive; aliases follow renames. A name that
   * several repo IDs answer to is ambiguous and held as unregistered.
   */
  #classify(name: string): ResolvedConversationProject {
    const lower = name.toLowerCase();
    const matches = this.#options.repositories.filter(
      (repository) =>
        repository.currentName.toLowerCase() === lower ||
        repository.aliases.some((alias) => alias.toLowerCase() === lower),
    );
    const match =
      new Set(matches.map((repository) => repository.repoId)).size === 1
        ? matches[0]
        : undefined;
    return match === undefined
      ? { kind: "unregistered", name_with_owner: name, repo_id: null }
      : {
          kind: "repository",
          name_with_owner: match.currentName,
          repo_id: match.repoId,
        };
  }
}

const UNRESOLVED: ResolvedConversationProject = {
  kind: "unresolved",
  name_with_owner: null,
  repo_id: null,
};
const NO_REPOSITORY: ResolvedConversationProject = {
  kind: "no_repository",
  name_with_owner: null,
  repo_id: null,
};
