import { open, readFile, truncate } from "node:fs/promises";

import { dirnameOf } from "./canonical-path-validation.js";
import {
  appendDurable,
  assertRegularFileOrMissing,
  fsyncDirectory,
} from "./durable-fs.js";
import { hasErrorCode } from "./error-code.js";

export const LINE_FEED = 0x0a;

/**
 * Moves an incomplete final line, left by an interrupted append, to
 * `<log>.corrupt` and truncates the log to its last complete line.
 */
export async function quarantineIncompleteTail(
  displayPath: string,
  absolutePath: string,
): Promise<void> {
  const bytes = await readFileIfPresent(absolutePath);
  if (bytes === null || bytes.length === 0 || bytes.at(-1) === LINE_FEED) {
    return;
  }
  const completeLength = bytes.lastIndexOf(LINE_FEED) + 1;
  const corruptPath = `${absolutePath}.corrupt`;
  await assertRegularFileOrMissing(corruptPath, displayPath);
  await appendDurable(corruptPath, bytes.subarray(completeLength));
  await fsyncDirectory(dirnameOf(corruptPath));
  await truncate(absolutePath, completeLength);
  const handle = await open(absolutePath, "r+");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function readFileIfPresent(path: string): Promise<Buffer | null> {
  try {
    return await readFile(path);
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) return null;
    throw error;
  }
}
