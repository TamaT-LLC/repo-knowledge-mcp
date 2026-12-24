# 同梱しているスキル

`kamae`と`kamae-review`は、サーバーサイドTypeScriptの設計とレビューに使うスキルです。
[iwasa-kosui/kamae-ts](https://github.com/iwasa-kosui/kamae-ts)（MIT License）の次のcommitを、内容を変えずに取り込んでいます。

- commit: `d5e413f1e3c6bd78907e93de911427bc88feac40`
- 取り込み元: `skills/kamae/`、`skills/kamae-review/`、`LICENSE`

`kamae-review`は`../kamae/`を参照するため、2つを必ず一緒に置いてください。

## このrepositoryでの読み替え

このrepositoryに合わせた規約は[`.claude/rules/`](../rules/)の`kamae-*.md`にあります。
スキル本文と規約が食い違うときは、規約を優先します。
スキル本文は編集せず、読み替えは規約へ書いてください。

upstreamの`rules/README.md`と`rules/defaults/`は取り込んでいません。
スキル本文にあるそれらへのリンクは切れますが、`defaults`が定める2項目（`result-library`、`validation-library`）は同名の規約で上書きしています。

## 更新する

1. upstreamの差分を読み、エージェントへの指示として問題がないか確認する。
2. `kamae/`と`kamae-review/`を新しいcommitの内容で置き換え、それぞれへ`LICENSE`をコピーする。
3. このファイルのcommitを書き換える。
4. 2つのスキルが読むruleの名前や形式が変わっていないか確認する。
