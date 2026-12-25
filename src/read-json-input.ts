import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

/**
 * Reads a JSON file named on a command line. A syntax error names the file
 * only: the parser's message quotes the text it stopped at, which must not
 * reach a CI log from a fixture that has not passed its checks.
 */
export async function readJsonInput(path: string): Promise<unknown> {
  const resolvedPath = resolve(path);
  const content = await readFile(resolvedPath, "utf8");
  try {
    return JSON.parse(content) as unknown;
  } catch {
    throw new Error(`Invalid JSON in ${resolvedPath}`);
  }
}
