---
name: result-library
description: Result ライブラリは使わず、判別可能な union と code 付き Error を使い分ける
applies-to: "*"
type: library-preference
alwaysApply: false
paths:
  - "src/**/*.ts"
  - "test/**/*.ts"
---

# 失敗の表し方

このrepositoryはResultライブラリに依存しない。`neverthrow`などを新しく追加する変更は、先に利用者へ確認する。

- 呼び出し側が分岐して処理を続ける結果は、判別可能なunionで返す。例: `FinalizeReceiptLookup`の`miss`と`replay`。
- 処理を中断する失敗は、`code`を持つ`Error`の派生classを投げる。`code`は文字列リテラルのunionにする。
- `catch`では、扱える`code`だけを処理し、それ以外は元のerrorを投げ直す。errorの`code`は`src/error-code.ts`の`hasErrorCode`と`errorCodeOf`で調べ、`as NodeJS.ErrnoException`を使わない。
