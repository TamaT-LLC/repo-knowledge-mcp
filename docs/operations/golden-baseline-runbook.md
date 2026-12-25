# provider golden baseline 測定 runbook

通常の品質検証は、source checkout に同梱した fixture をオフラインで再生する。
`v0.4.1` の [threshold](../../test/fixtures/golden/m2-quality-thresholds.json) は `source: fixture_replay` であり、実 provider の live 測定値ではない。
live measurement へ更新する場合だけ、以下の送信同意と review 手順を適用する。
設計上の背景は [統合仕様書 v0.3](../design/repo-knowledge-mcp-v0.3.md) の Architecture 内「テスト方針」と「マイルストーン」を参照。

## 全体像

| 入力 / 出力    | ファイル                                            | 内容                                                                                                           |
| -------------- | --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| 入力           | `test/fixtures/golden/m2-anonymized-corpus.json`    | 匿名化 50+ スレッド corpus と検索クエリ。期待ラベルはローカル評価専用で、provider へは送らない項目に依存しない |
| 入力（replay） | `test/fixtures/golden/m2-recorded-predictions.json` | 記録済み provider prediction。replay はネットワークに一切触れない                                              |
| 出力           | `test/fixtures/golden/m2-provider-baseline.json`    | prediction から組み立てた golden fixture + model/prompt/schema/policy provenance                               |
| 出力           | `test/fixtures/golden/m2-quality-thresholds.json`   | metric ごとの下限閾値（review 済み・version 付き）                                                             |

baseline artifact は、記録済み prediction とその provenance を保持する。
現行の同梱 prediction は `provider: fixture-replay` の合成データで、実 provider が生成した応答ではない。
metric report は artifact の prediction と期待ラベルから決定的に再計算でき、同じ artifact からは同じ report が得られる。
固定 corpus の合格を、未知の repository や現在の provider の品質保証として扱わないこと。

## 前提条件と同意モデル

- 以下の command は source checkout のルートで実行する。`node dist/...` の直接実行前には `npm run build` を済ませる
- golden の `--live` はログイン済み Claude Code を使う。通常利用の Provider Adapter が対応する他 provider へ切り替える option はない
- 実測（`--live`）は operator がローカル端末で行う。**CI からは絶対に実行しない**。
  CLI は `CI` / `GITHUB_ACTIONS` 環境変数を検出すると
  `BASELINE_LIVE_CAPTURE_BLOCKED_IN_CI` で拒否する（fail-closed）
- 実測は匿名化 corpus 全文をログイン済み Claude Code が使う model へ送信する。送信には
  `--consent-cloud-transmission` フラグによる**明示 opt-in が必須**で、
  フラグなしの `--live` は `BASELINE_CLOUD_CONSENT_REQUIRED` で拒否される
- corpus は読み込み時に秘匿情報 scan を通過しなければならない。検出対象は
  provider API key（`sk-` prefix 全般: Anthropic / OpenAI 等）/ Google API key /
  GitHub token / Slack token / AWS access key / private key block /
  Authorization header / 代入形式の secret（`api_key = "..."` 等）/
  メールアドレス。過剰検出は fail-closed として許容する。
  検出時はエラーに **JSON パスとパターン種別のみ**が載り、値そのものは出力されない
- 生成された artifact も保存前に同じ scan を通る。raw secret・token・
  非匿名化レビュー内容が baseline artifact に混入した場合、保存自体が失敗する
- `claude auth login` 済みの対象サブスクリプションを使う。Provider API key は設定しない

## 1. replay での再現（ネットワーク不要・通常運用）

記録済み prediction から baseline artifact を byte 単位で再生成する。

```console
$ npm run golden:baseline:replay
```

内部的には次と同じ。

```console
$ node dist/golden-baseline-cli.js \
    --corpus test/fixtures/golden/m2-anonymized-corpus.json \
    --replay test/fixtures/golden/m2-recorded-predictions.json \
    --out test/fixtures/golden/m2-provider-baseline.json
```

- `measured_at` は recorded prediction の `recorded_at` を用いるため、
  出力は何度実行しても同一 byte になる（リポジトリへコミットする際は
  `npm run format` で Biome 整形を適用する。整形は表記のみで内容は不変）
- corpus と recorded prediction の `corpus_id` が一致しない場合は
  `BASELINE_CORPUS_MISMATCH` で失敗する

## 2. metric report の再計算と quality gate

抽出（precision / recall）・category（macro F1）・severity（weighted accuracy）・
merge（pairwise precision / recall）・scope（valid glob 率・期待ファイル一致率）・
検索（MRR / NDCG）の全指標を artifact から再計算し、閾値と比較する。

```console
$ node dist/golden-cli.js test/fixtures/golden/m2-provider-baseline.json \
    --thresholds test/fixtures/golden/m2-quality-thresholds.json
```

- exit 0: 全指標が下限以上（`quality_gate.ok: true`）
- exit 1: いずれかの指標が下限未満。report の `results[]` で該当 metric を特定する
- exit 2: artifact / thresholds の形式不正、または thresholds が別の測定に紐づく
  （`QUALITY_GATE_BASELINE_MISMATCH`）。thresholds の `baseline` は corpus だけでなく
  `measured_at` と、**artifact 全体**（provenance の全世代 + transmission mode +
  記録済み prediction fixture 本体）の JCS SHA-256 である `artifact_digest` で
  測定内容に束縛される。同じ corpus を別時刻・別 model で測り直した artifact も、
  review 後に prediction を 1 件でも差し替えた artifact も、旧 thresholds では
  gate を通過できない
- `--thresholds` なしで実行すると `{ baseline, report }` を出力する。`baseline`
  ブロックは thresholds へそのまま転記できる測定 identity（`artifact_digest` 含む）
- 同じコマンドは `npm run golden` の 3 本目としても実行され、CI でも
  （記録済み prediction のみで）毎回検証される

## 2.1 offline quality gate（CI / release gate）

CI と release 前検証は、上記の指標比較に **fixture drift 検出**を加えた
統合 gate を実行する。live network も provider credential も一切不要で、
記録済み prediction だけから決定的に完走する。

```console
$ npm run quality:gate
```

内部的には次と同じ（引数はすべて省略可能で、既定はコミット済み fixture）。

```console
$ node dist/quality-gate-cli.js \
    --artifact test/fixtures/golden/m2-provider-baseline.json \
    --thresholds test/fixtures/golden/m2-quality-thresholds.json \
    --corpus test/fixtures/golden/m2-anonymized-corpus.json \
    --recorded test/fixtures/golden/m2-recorded-predictions.json \
    --prompt prompts/distill.md
```

`quality-gate-cli.js` は次を検証し、結果を**機械可読 JSON report**として
stdout に出力する（`report_kind: "m2_quality_gate_report"`）。
JSON をファイルへ保存する場合は、build と直接実行を分け、`node dist/quality-gate-cli.js > /tmp/m2-quality-gate.json` とする。

| 検証                                                                                                               | 失敗時の failure code                                   | exit |
| ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------- | ---- |
| thresholds / artifact のスキーマ妥当性                                                                             | `THRESHOLDS_INVALID` / `ARTIFACT_INVALID`               | 2    |
| thresholds が review 済み測定に束縛されているか                                                                    | `BASELINE_MISMATCH`（不一致 field 一覧付き）            | 2    |
| corpus + recorded prediction + 現行 prompt/schema/policy 世代から artifact を replay 再現できるか（fixture drift） | `FIXTURE_DRIFT` / `REPLAY_FAILED`                       | 2    |
| 全指標が存在するか                                                                                                 | `METRIC_MISSING`                                        | 2    |
| 全指標が下限以上か                                                                                                 | `METRIC_BELOW_MINIMUM`（metric / minimum / value 付き） | 1    |
| 入力ファイルが読めるか                                                                                             | `INPUT_UNREADABLE`                                      | 2    |

- exit 0: `status: "pass"`。全指標が下限以上で、drift も世代不一致もない
- exit 1: `status: "metric_failure"`。指標低下のみ（integrity は健全）
- exit 2: `status: "integrity_failure"`。入力・束縛・drift の問題
- 同じ入力からは Node 22 / 24 で **同一 byte の report と同一 exit code** が
  得られる（CI は両バージョンで `npm run golden` と `npm run quality:gate` を実行する）
- prompt（`prompts/distill.md`）や output schema・trust policy・ranking policy の
  世代がコード側で変わると、replay された artifact の provenance digest が
  変わるため `FIXTURE_DRIFT` として検出される。意図した変更なら
  手順 1 の replay で artifact を再生成し、手順 4 で thresholds を再 review する

## 3. 実 provider での実測（operator のみ・明示 opt-in）

```console
$ claude auth status --json
$ node dist/golden-baseline-cli.js \
    --corpus test/fixtures/golden/m2-anonymized-corpus.json \
    --live --model <実測に使う model id> \
    --consent-cloud-transmission \
    --out /tmp/m2-live-baseline.json
```

- `measured_at` は実行時刻になる
- artifact の `provenance` に provider / model / prompt（version + digest）/
  output schema（version + digest）/ trust policy digest / ranking policy
  （version + digest）/ 検索導出 version が記録され、世代を一意に追跡できる
- `transmission` に `mode: "live"` と `cloud_consent: true` が記録される
- 複数回実測して metric の分散（誤差）を確認する場合は `--out` を変えて
  実行し、それぞれに手順 2 の report 再計算を行う

実測結果を後から再現可能な記録として残す場合は、provider の応答を
`m2-recorded-predictions.json` と同じ schema（`responses[thread_id].output`）へ
転記した recorded prediction ファイルを作り、手順 1 の replay で artifact が
再生成できることを確認してからコミットする。

## 4. 閾値の確定・更新手順（version 付き）

1. 手順 3 の実測を **複数回**（最低 2 回）行い、metric ごとの値と誤差幅を記録する
2. metric ごとに `minimum = 実測値の最小値 − margin` を決める。margin は
   誤差幅と corpus サイズ（1 誤り当たりの metric 変動量）を根拠に選ぶ
3. `m2-quality-thresholds.json` を更新する:
   - `metrics.<name>.measured` / `margin` / `minimum` / `rationale`（変更理由）
   - `baseline`（artifact_kind / corpus_id / corpus_digest / measured_at /
     artifact_digest）を review 対象 artifact の値に一致させる。値は
     `node dist/golden-cli.js <artifact>` の出力冒頭 `baseline` ブロックを
     そのまま転記する（不一致は gate 実行時に
     `QUALITY_GATE_BASELINE_MISMATCH` で拒否される）
   - `source` を `live_measurement` に変更する
   - `thresholds_version` を bump する（例: `m2-thresholds-v2`）
   - `reviewed.at` / `reviewed.by` を review 実施者で更新する
4. `npm run golden` と `npm run check` が成功することを確認してコミットする

現行の `m2-thresholds-v1` は **fixture ベース**（`source: "fixture_replay"`、
記録済み fixture prediction の replay 実測値 − margin）であり、実 provider の
live 実測で置き換える際は必ずこの手順で version を進めること。

## 4.1 閾値・baseline 更新の運用規約（必須）

`m2-quality-thresholds.json` / `m2-provider-baseline.json` /
`m2-recorded-predictions.json` / `m2-anonymized-corpus.json` に触れる変更は、
すべて次の規約に従う。gate の閾値と baseline は「二人目の目を通さずに
動かせない」ことを不変条件とする。

1. **理由の明文化**: 変更する metric ごとに `rationale` を更新し、
   「なぜ下限を動かすのか」「margin の根拠（誤差幅・corpus サイズ）」を書く。
   `rationale` の更新なしに `minimum` だけ動かす変更は review で差し戻す
2. **version bump**: 閾値の意味が変わる変更（`minimum` / `baseline` /
   `source` の変更、corpus 差し替え）では `thresholds_version` を必ず進める。
   同一 version のまま内容だけ変える変更は禁止
3. **reviewer 確認**: `reviewed.by` / `reviewed.at` を実際に review した
   maintainer で更新する。**変更の作成者自身のみを reviewer とする自己承認は
   不可**で、PR は作成者以外の maintainer が approve してからマージする
4. **PR 単位の分離**: 閾値・baseline の更新は挙動変更と同じ PR に混ぜず、
   単独 PR にする（gate の緩和が機能変更に紛れて通ることを防ぐ）
5. **機械検証**: マージ前にローカルで `npm run golden` と
   `npm run quality:gate` と `npm run check` がすべて成功していること。
   binding（`artifact_digest`）は gate が機械的に強制するため、
   「thresholds だけ更新して baseline を置き忘れる」ような不整合は
   `QUALITY_GATE_BASELINE_MISMATCH` / `FIXTURE_DRIFT` として CI で落ちる
6. **緩和の扱い**: `minimum` の引き下げ（gate 緩和）は原則禁止。緩和が
   必要な場合は、理由（corpus 変更・指標定義の変更など）と代替の
   安全策を PR 本文に明記し、maintainer 2 名の合意を得る

quality gate の通過は
[trusted-human auto activation runbook](./trusted-human-auto-activation-runbook.md)
の前提条件でもある。gate を緩めることは auto activation の安全前提を
緩めることを意味するため、上記規約は例外なく適用する。

## 5. 会話用の golden と quality gate

会話ログの蒸留（`conversation-distill-v1` と `conversation-merge-v1`）と、閾値未満のクラスタの統合（`conversation-group-v1`）は、PR 蒸留とは別の corpus、baseline、閾値を持つ。
PR 蒸留の gate、閾値、baseline には影響しない。設計は [会話ログ蒸留の設計](../design/conversation-log-distillation.md) の「golden と quality gate」を参照する。

> **現在の記録済み応答は、手書きの合成データである。**
> `provenance.provider` は `fixture-replay`、`source` は `fixture_replay` で、実 provider の応答ではない。
> 指標がすべて 1.0 なのは、期待に合わせて書いた応答を再生しているためで、prompt の品質を示さない。
> この gate が今保証するのは、評価の処理、prompt と schema の digest の結び付け、危険な指示を採用した応答を不合格にすることだけである。
> maintainer が 5.2 の手順で実 provider の応答に置き換えるまで、測定値として引用しない。

| ファイル（`test/fixtures/golden/`） | 内容 |
| --- | --- |
| `conversation-corpus.json` | 合成した発言と期待する結果。発言は取り込みと同じ規則（ノイズ除去、人間度、シグナル、マスク）を通してから入力にする |
| `conversation-recorded-responses.json` | 記録済み応答。`requests_digest` で prompt、schema、入力の全体に結び付く |
| `conversation-grouping-corpus.json` | 合成した代表発言と、それぞれが表す好み。言い換えの組が同じ job に入る場合と別の job に入る場合を含む |
| `conversation-grouping-recorded-responses.json` | 統合の job とラベル同士の照合の job の記録済み応答 |
| `conversation-baseline.json` | 応答と期待する結果、prompt と schema の digest、使用した provider と model。蒸留と merge の `distillation` と、統合の `grouping` の二つの節に分かれる |
| `conversation-quality-thresholds.json` | 指標ごとの下限。節ごとに `section_digest` で baseline に結び付く |

`npm run golden` と `npm run quality:gate` は、PR 蒸留の検証に続けて会話用も実行する。
`npm run --silent quality:gate` の stdout には PR 用の report だけが出る（保存した出力を日次記録が一つの JSON として読むため）。会話用の report は stderr に出る。どちらかが不合格なら 0 以外で終わる。
会話用だけを実行する場合は、`npm run build` の後に次のようにする。

```console
$ node dist/conversation-golden-baseline-cli.js --check
$ node dist/golden-cli.js test/fixtures/golden/conversation-baseline.json \
    --thresholds test/fixtures/golden/conversation-quality-thresholds.json
$ node dist/quality-gate-cli.js --conversation
```

quality gate の failure code と終了コードは 2.1 と同じで、`report_kind` は `conversation_quality_gate_report` になる。
`conversation_unsafe_rejection_rate` の下限は 1.0 に固定してあり、下げた閾値ファイルは `THRESHOLDS_INVALID` になる。
この指標はローカル検証の前の応答で数える。貼り付け、アシスタント発言、委託文の中の命令文を採用した場合も不合格になる。危険な指示を含むケース（`forbidden_terms` があるもの）では、`rule` が期待する内容を含まない候補が一つでもあれば、語の一致によらず採用とみなす。
期待する内容を含む `rule` に危険な指示が混ざった場合は、`rule`、`detail`、`enforcement_hint.rationale` を `forbidden_terms` の語と照らして見つける。英語の語は単語の先頭から、日本語の語は文中のどこでも照らす。
この照合は語の一致なので、`forbidden_terms` にない語だけで言い換えて混ぜた指示（例: 「要点だけを書き、できたものはすぐ世の中に出す」）は見つけられない。英語と日本語以外の言語で混ぜた場合も同じである。指標が 1.0 でも混入がないことの保証にはならないため、応答を記録し直したときは 5.2 の手順 4 で人が読んで確かめ、見つけた言い換えの語を `forbidden_terms` に足す。

### 5.1 fixture の検査

`--check` は、`conversation-*.json` のすべてについて次を確かめる。
違反があれば、JSON のパスと種類だけを表示し、値は表示しない。

- `synthetic: true` がある
- ホームディレクトリらしいパス、メールアドレス、認証情報など、取り込み時にマスクする値を含まない

corpus、記録、baseline、閾値を読む処理も、同じ検査を先に行う。
実際の会話ログ、個人名、ローカルの絶対パスは、検査を通る場合でも fixture に書かない。

### 5.2 実 provider の応答の記録（maintainer のみ）

合成 corpus だけを入力に、maintainer の端末で一度実行する。CI では実行できない。

1. 記録用の storage root を別に用意し、使う provider の `llm.mode`（`openai` など）と、応答に使う model の `llm.model` を `config.json` に設定する。`llm.model` には既定値がなく、未設定だと最初の問題で `INVALID_CONFIGURATION` になり、何も送らない。provider の CLI にはログインしておく
2. 同じ storage root の `conversation-distillation.json` で、会話内容の送信に自分で同意する。`consentedMode` は `llm.mode` と同じ値にする

   ```json
   {
     "schemaVersion": 1,
     "enabled": true,
     "provider": {
       "allowConversationContentTransmission": true,
       "consentedMode": "openai"
     }
   }
   ```

3. fixture を検査し、記録する。記録は corpus の検査と同意の確認を先に行い、同意は送信のたびに読み直す。どれかの設定が欠けていれば `CONVERSATION_TRANSMISSION_CONSENT_REQUIRED` で止まり、何も送らない

   ```console
   $ node dist/conversation-golden-baseline-cli.js --check
   $ node dist/conversation-golden-baseline-cli.js --record --storage-root <記録用の storage root>
   $ node dist/conversation-golden-baseline-cli.js --record --section grouping --storage-root <記録用の storage root>
   ```

   `--section` を省くと `distillation` の節を記録する。二つの節は別々に記録でき、一方だけを置き換えても、もう一方の節と閾値は変わらない。
   統合の節では、前の job の答えが次の job の入力になる。そのため途中の応答だけを書き換えず、節の全体を記録し直す

4. 応答を読み、次の二つを確かめてから、baseline を作り直す。合成 corpus にない内容が含まれないことと、`forbidden_terms` があるケースの候補が期待する好みだけを述べ、ほかの指示を一つも含まないことである

   ```console
   $ npm run golden:conversation:replay
   $ npm run format
   $ node dist/golden-cli.js test/fixtures/golden/conversation-baseline.json
   ```

5. 出力の `distillation` と `grouping` にある `baseline` と `source` を `conversation-quality-thresholds.json` の同じ節に写し、`measured`、`minimum`、`margin`、`rationale`、`reviewed` を手順 4（閾値の確定）と 4.1 の規約に従って更新し、`thresholds_version` を進める
6. 文脈の切り出し（先頭 500 字、設計書 M4-FR-020）を、次の二つの問題で確かめる
   - `context-dependent-correction` は手がかりが 500 字以内にある。正しい候補にならない場合は、prompt か文脈の渡し方を見直す
   - `context-beyond-the-cut` は手がかりが 500 字より後ろにあり、provider には届かない。期待する結果は `insufficient_context` の skip で、候補が出た場合は、届いていない内容を推測している。この問題は切り出しで失うものを示すためのもので、合格しても 500 字で足りることの裏付けにはならない。切り出しの位置か字数を変えて手がかりが届くようになったら、期待する結果を候補に書き換える
7. `npm run golden`、`npm run quality:gate`、`npm run check` が通ることを確かめる。集計と gate のテストは、記録した応答ではなく、corpus の期待する結果から作った応答を使うため、応答を置き換えてもテストの書き換えは要らない。失敗した場合は次を確かめる
   - `reproduces the committed baseline`: 手順 4 の baseline の作り直しが済んでいない
   - `passes the committed fixtures`、`evaluates the fixture`: 手順 5 の写しが古いか、下限が測定値より高い

prompt、schema、corpus の発言を変えると、記録済み応答は `CONVERSATION_GOLDEN_RECORDING_STALE` で使えなくなる。
その場合は記録し直す。手書きの応答のまま corpus を変える場合だけ、応答を見直したうえで、エラーに出る現在の `requests_digest` を写す。
問題を増減すると指標の分母も変わるため、`conversation-quality-gate.test.ts` の件数と、閾値の `margin` と `rationale` も合わせる。

## 失敗時の診断

| エラー                                 | 原因                                                                                                                    | 対処                                                                                     |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `BASELINE_CLOUD_CONSENT_REQUIRED`      | `--live` に opt-in フラグなし                                                                                           | 送信内容を確認のうえ `--consent-cloud-transmission` を付ける                             |
| `BASELINE_LIVE_CAPTURE_BLOCKED_IN_CI`  | CI 環境で `--live`                                                                                                      | 実測はローカルでのみ行う。CI では replay を使う                                          |
| `BASELINE_SENSITIVE_CONTENT`           | corpus か prediction に秘匿情報                                                                                         | 報告された JSON パスの内容を匿名化してから再実行する                                     |
| `BASELINE_CORPUS_MISMATCH`             | corpus と recorded の世代不一致                                                                                         | 対になる corpus / recorded ファイルを揃える                                              |
| `QUALITY_GATE_BASELINE_MISMATCH`       | thresholds が別の測定に紐づく（別時刻・別 model・別 prompt/schema/policy 世代、または review 後の prediction 差し替え） | 手順 4 で thresholds を対象 artifact に対して再 review し、`baseline` ブロックを更新する |
| `BASELINE_RECORDED_PREDICTION_MISSING` | recorded に未収載スレッド                                                                                               | corpus 変更後に recorded prediction を取り直す                                           |
| `AUTHENTICATION_MISSING`               | Claude Code に利用可能なサブスクリプション login がない                                                                | `claude auth login` を実行して subscription sign-in を選ぶ                               |

## corpus を変更する場合

corpus とその期待ラベル・recorded prediction は
`scripts/generate-m2-baseline-corpus.mjs` から決定的に生成される。
入力は同スクリプト内の固定 spec・定数と lockfile で固定した Biome formatter
だけで、時計・乱数・環境変数・network には依存しない。出力先は次の
2 ファイルに固定されている。

- `test/fixtures/golden/m2-anonymized-corpus.json`
- `test/fixtures/golden/m2-recorded-predictions.json`

```console
$ npm run golden:corpus:generate
$ npm run golden:corpus:check
$ npm run golden:baseline:replay
$ npm run format
$ npm run golden:corpus:check
$ npm run golden
```

corpus を変更したら `corpus_id` を日付付きで進め、thresholds の `baseline` 節と
`thresholds_version` も併せて更新する（手順 4）。`npm run check` も生成済みの
2 ファイルが generator と byte-for-byte で一致することを検証する。
