---
name: repo-knowledge-conventions
description: kamae の原則をこの repository に当てはめるときの読み替え
applies-to: "*"
type: convention
alwaysApply: false
paths:
  - "src/**/*.ts"
  - "test/**/*.ts"
---

# kamaeの読み替え

## 計算と副作用を分ける

- 何を書き込むかの決定は、値を受け取って値を返す純粋な関数にする。時刻、ID、読み取り結果は引数で渡す。
- lock、ファイル、network、DBの操作は、決定を呼び出す側に置く。
- 引数で受け取った配列、`Map`、objectを書き換えて結果を返さない。集計のための変更は、関数の中で作った値に限る。
- 1つの関数が検証、決定、I/O、報告のうち複数を担うときは分ける。

## 判別子

- プロセス内だけで使うunionの判別子は`kind`にする。
- JSON、JSONL、MCPの応答、CLIの出力に現れる型は、既存のfield名（`state`、`phase`、`reason`、`event`、`outcome`、`status`）を保つ。公開済みの形式なので`kind`へ改名しない。
- 特定の状態にしかないfieldは、optionalにせず、その状態の型だけに置く。

## 型の書き方

- `interface`と`readonly` propertyを使う既存の書き方を認める。unionは`type`で書く。
- 新しい依存の契約は、function property記法で書く。
- branded typeは一括では導入しない。境界のschemaと公開APIに影響するため、導入するときは対象のIDごとに合意を取る。

## 個人情報と秘密情報

`Sensitive<T>`は使わない。会話ログは保存前に`conversation-redaction.ts`でmaskし、外部送信の前に`sensitive-content.ts`で検査する。レビューでは、この2つを通らない経路がないかを確認する。
