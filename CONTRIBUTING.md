# Contributing to repo-knowledge-mcp

Issue、文書、テスト、コードへの貢献を歓迎します。
このプロジェクトはPull Requestのレビュー内容をローカルへ永続化するため、機能の正しさに加えてprivacyと監査可能性を重視します。

## 報告先を選ぶ

- 再現可能な不具合は[Bug report](https://github.com/TamaT-LLC/repo-knowledge-mcp/issues/new?template=bug_report.yml)から報告してください。
- 機能提案は[Feature request](https://github.com/TamaT-LLC/repo-knowledge-mcp/issues/new?template=feature_request.yml)から提案してください。
- security vulnerabilityはpublic Issueへ書かず、[private vulnerability report](https://github.com/TamaT-LLC/repo-knowledge-mcp/security/advisories/new)から報告してください。

Issueを作る前に、既存Issueと[READMEのトラブルシュート](./README.md#troubleshooting)を確認してください。
質問に診断結果を添える場合は、token、review本文、diff、個人情報、private repository名を除いてください。

## 開発環境を準備する

Node.js 22.13.0以上の22.x、または24.0.0以上を使用してください。
CLI の対話操作を検証するテストでは Python 3 の PTY を使うため、`python3` を PATH に追加してください。
CIの検証対象はNode.js 22、24、26です。許容範囲の正本は[package.json](./package.json)の`engines.node`です。
ただし開発ではNode.js 25を使えません。テストに使うVitest 5の`engines.node`が`^22.12.0 || ^24.0.0 || >=26.0.0`で、25を含まないためです。
依存packageのlifecycle scriptは、registry signatureと既知vulnerabilityを確認してから実行します。

```console
npm ci --ignore-scripts
npm run install-scripts:check
npm audit --audit-level=high
npm audit signatures
npm rebuild
npm run build
```

GitHub連携を含む手動確認では、対象repositoryを読めるaccountで`gh auth status`が成功することも確認してください。

## 変更を作る

`main`への直接pushは保護されています。
変更ごとに短いbranchを作り、目的と関係しない変更を同じPull Requestへ含めないでください。

不具合修正には、修正前に失敗し、修正後に成功するテストを追加してください。
公開されるinterface、設定、運用手順を変える場合は、READMEまたは該当runbookも更新してください。
現行ガイドと過去の設計・検証記録は[ドキュメント一覧](./docs/README.md)で区別しています。
過去のrelease reportやpilot reportの実測値を、現在のテスト結果で上書きしないでください。
`prompts/distill.md`は実行時に読み込むpromptです。文章だけの修正でも蒸留のdigestとquality gateに影響します。

fixtureには合成データか匿名化済みデータだけを使用してください。
実際のreview本文、credential、個人情報、private repositoryの識別子をcommitしてはいけません。
テストからcloud transmissionを有効にせず、networkとcredentialがない環境でもgateが動く状態を保ってください。

## 変更を検証する

commit前にformatを適用し、repositoryのgateを実行してください。

```console
npm run format
npm run check
npm run golden
npm run quality:gate
npm run package:smoke
```

文書だけの変更でも、少なくとも`npm run docs:check`と`npm run format:check`を実行してください。
Pull RequestのCIはNode.js 22、24、26で全gateを再実行します。

### Coverage gate

`npm run check`は全テストをcoverage付きで1回実行して4指標の最低値を検証し、続けて`npm run test:compiled:run`で、`compileWhenHot`の印を付けたスキーマを最初の使用でコンパイルした状態のテストをもう一度実行します（子プロセスで動くe2eは除きます）。
coverageだけを確認する場合は`npm run test:coverage`を実行してください。
閾値検査そのものの回帰テストは`npm run test:coverage-thresholds`で実行できます。

CLIの引数処理、setup、ジョブの状態遷移、評価・運用用CLIの実行処理には、ファイルごとの最低値も設定しています。
対象と数値は[coverage.config.mjs](coverage.config.mjs)の`coverageFileThresholds`を参照してください。
全体のcoverageが基準を満たしていても、対象ファイルのどれかが最低値を下回れば失敗します。

`golden`、`golden-baseline`、`quality-gate`、`pilot-daily-record`のCLIテストは、同じケースをプロセス内とsubprocessで実行します。
プロセス内では`*-command.ts`の引数検証・出力・終了コードを計測し、subprocessでは実際の起動経路を確認します。
起動だけを担う`*-cli.ts`もglobal coverageの集計に残します。

対象は`src/**/*.ts`の全ファイルです。
直接実行されるCLI entry pointも対象に含め、未importのファイルは0%として集計します。
実行コードを持たない`src/**/*.d.ts`だけを除外します。
テスト、fixture、build script、設定ファイルは製品の実行コードではないため対象外です。

現在のglobal閾値は次のとおりです。正本は[coverage.config.mjs](./coverage.config.mjs)の`coverageThresholds`です。
比較用の初期baselineは、2026-08-24にmainの`a1effb66a275d4929dba0d02f84818c8297a20ef`をNode.js 24.19.0で測定した値です。
最新のcoverageは、対象commitで`npm run test:coverage`を実行して確認してください。

| 指標 | 初期baseline（2026-08-24） | 現在の閾値 |
| --- | ---: | ---: |
| Lines | 84.60% | 84% |
| Branches | 73.60% | 73% |
| Functions | 91.59% | 91% |
| Statements | 83.78% | 83% |

閾値はmainでcoverageが上がったときに引き上げ、原則として下げません。
更新時はNode.js 22、24、26で`npm run test:coverage`を実行し、最も低い実測値を超えない整数へ変更してください。
除外対象の追加や閾値の引き下げが必要な場合は、理由と影響範囲をIssueとPull Requestへ記録してください。

## Pull Requestを作る

Pull Requestには、変更理由、変更内容、関連Issue、検証結果を記載してください。
実行できなかった検証がある場合は、理由と影響範囲を明記してください。

次の変更では、privacyとreleaseへの影響を本文で説明してください。

- 外部送信の対象またはopt-in条件を変える変更
- trust、approval、knowledge statusを変える変更
- canonical data、migration、recoveryを変える変更
- npm packageの内容またはrelease workflowを変える変更

CODEOWNERSのreviewと必須CIが完了するまでmergeできません。
version tag、GitHub Release、npm publishはmaintainerが[release runbook](./docs/operations/npm-release-runbook.md)に従って実行します。
依存packageとGitHub Actionsの更新は[dependency update runbook](./docs/operations/dependency-update-runbook.md)に従って実行します。

## 行動規範

すべての参加者は[Code of Conduct](./CODE_OF_CONDUCT.md)に従ってください。
