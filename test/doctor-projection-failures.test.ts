import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { inspectSqliteProjection } from "../src/doctor/checks-projection.js";

/** What the projection's files and database answer, instead of real ones. */
const faults: {
  opened: unknown[];
  openError?: Error | undefined;
  quickCheck: string;
  released: number;
  walError?: string | undefined;
} = { opened: [], quickCheck: "ok", released: 0 };

vi.mock("better-sqlite3", () => ({
  default: class {
    constructor(...args: unknown[]) {
      faults.opened.push(args[1]);
      if (faults.openError !== undefined) throw faults.openError;
    }
    close(): void {}
    pragma(): string {
      return faults.quickCheck;
    }
    prepare(): never {
      throw new Error("no such table");
    }
  },
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    lstat: async (...args: Parameters<typeof actual.lstat>) => {
      if (faults.walError !== undefined && String(args[0]).endsWith("-wal")) {
        throw Object.assign(new Error("denied"), { code: faults.walError });
      }
      return actual.lstat(...args);
    },
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      const close = handle.close.bind(handle);
      handle.close = () => {
        faults.released += 1;
        return close();
      };
      return handle;
    },
  };
});

const HEADER = Buffer.concat([
  Buffer.from("SQLite format 3\0", "binary"),
  Buffer.from([0x10, 0, 2, 2]),
]);
let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "rkm-projection-"));
  Object.assign(faults, {
    opened: [],
    openError: undefined,
    quickCheck: "ok",
    released: 0,
    walError: undefined,
  });
});

afterEach(() => rm(root, { force: true, recursive: true }));

/** The checks for a projection file holding a WAL-format header. */
async function inspect(mode = 0o600) {
  await writeFile(join(root, "index.sqlite"), HEADER, { mode });
  return inspectSqliteProjection(root, null, "R_repository", "owner/repo");
}

describe("projection failures", () => {
  it("reads the projection once and only as a read-only copy", async () => {
    await inspect();

    expect(faults.opened).toEqual([{ readonly: true }]);
    expect(faults.released).toBe(1);
  });

  it("explains a snapshot SQLite cannot open", async () => {
    faults.openError = new Error("out of memory");
    const path = join(root, "index.sqlite");
    const remedy = "Run repo-knowledge reindex owner/repo.";
    const projection = {
      details: { error: "out of memory" },
      id: "sqlite.projection",
      message: "SQLite projection snapshot could not be opened read-only.",
      path,
      remedy,
      status: "fail",
    };

    expect(await inspect()).toEqual([
      {
        details: { error: "out of memory", sqlite_header: true },
        id: "sqlite.journal",
        message: "SQLite journal state or database header is invalid.",
        path,
        remedy,
        status: "fail",
      },
      projection,
    ]);

    faults.walError = "EACCES";
    expect((await inspect())[0]!.details).toMatchObject({
      wal_error: "EACCES",
    });

    // An exposed file is already reported under the journal's ID.
    await rm(path);
    expect(await inspect(0o644)).toEqual([
      expect.objectContaining({
        id: "sqlite.journal",
        message: "index.sqlite must be a mode-600 regular file.",
      }),
      projection,
    ]);
  });

  it("does not compare a projection whose WAL it cannot look at", async () => {
    faults.walError = "EACCES";

    expect(await inspect()).toMatchObject([
      { details: { wal_error: "EACCES" }, status: "fail" },
      { details: { wal_error: "EACCES" }, status: "warn" },
    ]);
  });

  it("fails a projection that does not pass quick_check", async () => {
    faults.quickCheck = "row 1 missing from index";

    expect((await inspect())[0]).toMatchObject({
      details: { quick_check: "row 1 missing from index" },
      id: "sqlite.journal",
      status: "fail",
    });
  });
});
