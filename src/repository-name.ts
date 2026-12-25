/** The two halves of a validated `owner/name` repository name. */
export interface RepositoryNameParts {
  readonly name: string;
  readonly owner: string;
}

/** Splits a name that `RepositoryNameSchema` has already accepted. */
export function splitRepositoryName(repository: string): RepositoryNameParts {
  const [owner, name, ...rest] = repository.split("/");
  if (!owner || !name || rest.length > 0) {
    throw new TypeError("repository must use owner/name form");
  }
  return { name, owner };
}
