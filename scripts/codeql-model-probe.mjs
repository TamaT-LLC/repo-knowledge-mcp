// 一時ファイル: GitHub 上の CodeQL が model pack を読むかを確かめたら消す。
import { readFile } from "node:fs/promises";

// 指摘されないはず（model pack で信頼した変数）。
export const readTrustedHome = () => readFile(process.env.REPO_KNOWLEDGE_HOME);

// 指摘されるはず（信頼していない変数）。
export const readOtherHome = () => readFile(process.env.CODEQL_PROBE_HOME);
