# repo-knowledge-mcp 利用と運用の詳細ガイド

公開準備中の `v0.4.4` source では、レビューを取得し、許可した経路で蒸留し、人間が承認したルールを coding agent へ提供します。
最初に動かす手順は [README](../../README.md#quick-start) を参照してください。
文書の対象と検証記録は[ドキュメント一覧](../README.md)にまとめています。

<a id="cli-commands"></a>

## CLI 操作一覧

通常の操作は次の command で行います。`[repo]` は `owner/repository` 形式で、省略時は workspace mapping または既定 repository から解決します。
明示指定には `--repo <owner/name>` または `--workspace <path>` も使えます。
repository を位置引数と `--repo` の両方で指定しないでください。

| command | 用途・主要 option |
| --- | --- |
| `setup [repo]` | 対話設定と初回同期。`--since <iso>` または `--all-history`、機械可読出力には `--json` |
| `doctor [repo]` | 認証、設定、storage、canonical data、projection の診断 |
| `sync [repo]` | 増分同期。`--since <iso>` の境界規則は後述。`--max-prs <n>` で 1 回の処理件数を制限。`--ingest-conversations` で同期の後に会話ログを取り込む |
| `schedule install <repo>` | sync の定期実行を登録。`--interval <minutes>`（既定 60）、`--max-prs <n>`、`--dry-run`、`--ingest-conversations`。macOS は LaunchAgent を登録し、Linux は crontab 行を出力するだけ |
| `schedule uninstall <repo>` | 定期実行を解除。`--dry-run` で確認のみ |
| `schedule status [repo]` | 登録済みの定期実行を JSON で表示 |
| `schedule print <repo>` | launchd plist または crontab 行だけを出力。`--format launchd\|cron`、`--ingest-conversations` |
| `ingest [repo] <pr>` | PR 番号を指定して一件取得 |
| `distill [repo]` | Provider Adapter が許可された pending job の処理 |
| `list [repo]` | knowledge の一覧。`--status proposed` などで絞り込み |
| `review [repo]` | 候補と変更提案を一つの TTY session で確認。会話由来の項目の見方は[会話由来の候補の確認](#conversation-review) |
| `review --global` | global ストアの候補を同じ形で確認 |
| `stats [repo]` | JSON 集計。`--bucket total` または `--bucket day --since <iso> --until <iso>` |
| `export [repo] --bootstrap` | 明示した repository または workspace を含む `get_rules` の呼び出し指示を出力。ルール本文の一括 export は未対応 |
| `serve` | stdio MCP server を起動。repository は `--repo` または `--workspace` で指定。`--allow-conversation-ingest` で `ingest_conversations` tool を、`--allow-conversation-distillation` で `prepare_conversation_distillation` と `submit_conversation_distillation` を公開 |
| `reindex [repo]` | canonical data から `index.sqlite` を再構築 |
| `redistill [repo] <selector>` | `--all`、`--author <login>`、`--prompt-version <version>`、`--failed`、`--outdated` の一つで再処理対象を選択 |
| `reconcile [repo] --write-derived-metadata` | 導出した metadata を明示的に保存 |
| `ingest-conversations` | 会話ログを会話データ領域へ取り込む。`--source claude-code\|codex\|all`、`--since <iso>`、`--dry-run`。詳細は[会話ログの取り込み](#conversation-ingest) |
| `distill-conversations` | 取り込んだ発言をクラスタにまとめ、閾値を満たすクラスタの蒸留 job を作る。`--store repository\|global\|all`、`--repo <owner/name>`、`--plan`、`--limit <n>`（既定 20、上限 1000）、`--group-pending`。会話内容の送信に同意していれば provider での蒸留まで行う。詳細は[会話ログの蒸留 job](#conversation-distill) |
| `conversations <status\|purge\|reset-key>` | 会話データ領域の確認と削除。詳細は[会話データの管理](#conversation-data) |

`redistill --outdated` は現在の prompt、schema、trust policy に対応する job がない thread だけを対象にします。
既存 job の強制リセットには使えません。
再処理待ちの job は、選択した Provider Adapter または host-assisted の経路で処理してください。
失敗した job は通常の `distill` だけでは再処理されません。canonical `events/distillation.jsonl` の `last_error` と provider の診断を確認して原因を直し、`repo-knowledge redistill owner/repository --failed` で再度 queue に入れた後、`repo-knowledge distill owner/repository` を実行します。
active rule がなく失敗した job だけが残る場合、MCP の `readiness.state` は `learning` のままで、`next_action` がこの復旧手順を示します。

管理操作には実 input/output TTY が必要です。repository は `--repo` または `--workspace` で指定します。

| command | 用途 |
| --- | --- |
| `approve <knowledge-id>` | proposed または stale な候補を承認 |
| `reject <knowledge-id>` | proposed または stale な候補を却下 |
| `edit <knowledge-id> <patch options>` | 本文や scope などを変更 |
| `approve-revision <proposal-id>` | 既存ルールへの変更提案を承認 |
| `add --active <fields>` | 手動ルールを active として追加 |

`edit` の patch options は `--rule`、`--detail`、`--category`、`--severity`、繰り返し指定できる `--scope` です。
`add --active` では `--rule`、`--detail`、`--category`、`--severity` が必須で、`--scope` と `--related-id` は任意です。
通常は ID を指定する管理 command より、内容をまとめて確認できる `review` を使います。

`record_outcome` は MCP tool であり、同名の CLI command は提供しません。
`--json` は `setup` 専用です（`conversations status` は互換のため受け付けますが、指定しなくても JSON を出力します）。`sync` と `stats` も既定で JSON を出力します。

## repository の解決と設定

既定の config は `~/.repo-knowledge/config.json` です。
JSON は strict に検証され、未知 key、無効な repository 名、矛盾する provider 設定を拒否します。
以下の全体例と、後続の節にある部分例は区別してください。
部分例は既存 config の該当項目へ反映し、`workspaceMappings` や trust 設定を消さないようにします。

```json
{
  "defaultRepo": "owner/repository",
  "repos": ["owner/repository"],
  "workspaceMappings": {
    "/absolute/path/to/repository": "owner/repository"
  },
  "llm": {
    "mode": "disabled",
    "allowCloudTransmission": false,
    "model": null
  },
  "mergeClassifier": {
    "mode": "provider",
    "allowCloudTransmission": false,
    "minimumSameConfidence": 0.9,
    "model": "jev-latest"
  },
  "repoPolicies": {},
  "hostAssistedDistillation": {
    "enabled": false,
    "allowReviewContentTransmission": false,
    "includeDiffHunk": false,
    "maxCharactersPerJob": 30000
  },
  "trust": {
    "trustedActorIds": [],
    "trustedLogins": [],
    "aiReviewers": {
      "greptile-apps[bot]": "greptile"
    },
    "sourceAliases": {},
    "externalContributors": "raw-only",
    "autoActivateTrustedHuman": false
  },
  "ingest": {
    "includeOutdated": true,
    "excludeAuthors": []
  }
}
```

repository は次の順序で解決します。

1. MCP tool の `repo`
2. MCP tool の `workspace_path`
3. server 起動時の `--repo` または `--workspace`
4. config の `workspaceMappings`
5. config の `defaultRepo`

GitHub 上で repository が rename された場合も、GraphQL node ID を使って同じ local store へ解決します。

保存先を分ける場合は、server と CLI の両方へ同じ `REPO_KNOWLEDGE_HOME` を設定してください。

```console
export REPO_KNOWLEDGE_HOME="$HOME/.repo-knowledge"
repo-knowledge doctor owner/repository
```

<a id="distillation"></a>

## 初回同期後の knowledge 処理

guided setup は review thread を raw evidence として保存し、蒸留が必要な thread に job を作ります。
外部送信を許可しない場合、job は pending のままローカルに残ります。

蒸留方法は Provider Adapter と host-assisted distillation の二つです。
どちらの方法でも、抽出結果は検証を通過してから、既定では proposed knowledge になります。
条件を満たして明示的に有効化した trusted-human auto activation だけが例外です。

proposed knowledge は一つの TTY session で確認できます。

```console
repo-knowledge review owner/repository
```

各候補では rule、再利用理由、scope、severity、source、trust、evidence、possible match、metadata の順に表示します。
操作は `approve`、`reject`、`skip`、`edit` です。
`skip` と途中終了は状態を変更しないため、次の session で同じ候補を確認できます。

表示後に候補が変更された場合、CLI は古い revision または ETag で書き込みません。
最新内容を再表示して判断を求めます。

## 外部送信を行わない場合

この節の OFF は外部蒸留を指します。`get_rules` などによる承認済み rule の通常出力は接続先 MCP client へ渡るため、すべての AI / 外部出力を禁止する設定ではありません。

`llm.mode` が `disabled` で、host-assisted の同意 flag がそろっていない場合、review content を LLM へ送りません。
raw evidence と pending job はローカルに保存されるため、後から送信方法を選べます。

```json
{
  "llm": {
    "mode": "disabled",
    "allowCloudTransmission": false,
    "model": null
  },
  "hostAssistedDistillation": {
    "enabled": false,
    "allowReviewContentTransmission": false,
    "includeDiffHunk": false,
    "maxCharactersPerJob": 30000
  }
}
```

## Provider Adapter で蒸留する

Provider Adapter は、ローカルでログイン済みの provider CLI を通じて distillation prompt と review data を送ります。
API key は設定しません。server は provider CLI の子 process へ渡す環境変数を実行・locale・proxy / custom CA・provider subscription 認証に必要な allowlist に限定し、GitHub token や cloud credential を含むその他の親 process 環境変数を除外します。
proxy / custom CA が必要な環境では、`HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY`、`NO_PROXY`（lowercase 版を含む）、`SSL_CERT_FILE`、`SSL_CERT_DIR`、`NODE_EXTRA_CA_CERTS` を引き継ぎます。proxy URL に credential を含める場合は、同一 OS user の process から読める secret として扱ってください。
Codex CLI では user config と rule の読み込みに加え、shell、browser、computer、plugin 等の tool feature と web search も無効化します。

| `llm.mode` | 利用する CLI | login / 確認 |
| --- | --- | --- |
| `anthropic` | Claude Code | `claude auth login` / `claude auth status --json` |
| `openai` | Codex CLI | `codex login` / `codex login status` |
| `xai` | Grok CLI | `grok login` / `GROK_DISABLE_API_KEY_AUTH=1 grok models` |

先に利用する CLI をインストールし、対象サブスクリプションへログインしてください。
その後、`setup` で provider と model を選ぶか、次のように config を設定します。

Anthropic（Claude Code）の設定例です。

```json
{
  "llm": {
    "mode": "anthropic",
    "allowCloudTransmission": true,
    "model": "your-anthropic-model-id"
  }
}
```

```console
claude auth login
repo-knowledge distill owner/repository
```

OpenAI の場合は次のように設定します。

```json
{
  "llm": {
    "mode": "openai",
    "allowCloudTransmission": true,
    "model": "your-openai-model-id"
  }
}
```

```console
codex login
repo-knowledge distill owner/repository
```

xAI の Grok を使う場合は次のように設定します。

```json
{
  "llm": {
    "mode": "xai",
    "allowCloudTransmission": true,
    "model": "your-grok-model-id"
  }
}
```

```console
grok login
repo-knowledge distill owner/repository
```

Provider の `llm.allowCloudTransmission` と Jev の `mergeClassifier.allowCloudTransmission` は同じ storage の全 repository と今後の repository が継承する global 既定値です。
setup の `Yes` はこの global 設定を更新します。既存の `repoPolicies` は変更せず、`No` でも既存同意は取り消しません。
Provider の `repoPolicies.<owner/name>.allowCloudTransmission` は `false` / `true` のどちらも global 同意に優先します。Jev では `allowCloudMergeClassification` が同じ役割を持ちます。
setup の初回同期前・結果と `doctor owner/repository` は対象 repository の実効状態、global 既定値、override を区別します。`setup --json` でも事前説明は stderr、結果 JSON は stdout に分離されます。
JSON の `transmission.provider` / `merge_classifier` は実効 route の状態、`global_defaults` は生の global 同意値、`repository_overrides` は明示値（未設定なら `null`）です。route が ON でも model / credential の readiness は doctor で別途検査します。
CLI の `ingest` / `sync` と MCP の `ingest_pr` / `sync_repo` は、Provider Adapter が有効なら取得後に蒸留も実行します。
GitHub からの取得だけを行う場合は、Provider Adapter を無効にしてください。
MCP server 起動後に `llm` 設定を変えた場合は、client から server を再接続して config を読み直してください。

Provider Adapter が送る data には、comment ID、本文、時刻、actor と trust の metadata、path、取得済み diff hunk、repository context、candidate、既存 rule の要約が含まれます。
host-assisted 用の `includeDiffHunk: false` は、この経路の diff を除外しません。
diff を送らずに蒸留したい場合は、Provider Adapter を無効にし、次の host-assisted 設定を使います。
これらの field は provider CLI を起動する前に sensitive-content scanner で検査されます。
検出時は `SENSITIVE_CONTENT_DETECTED` で処理を止め、provider process へ payload を渡しません。
error には検出値を含めず、field path と kind だけを返します。

<a id="jev-merge-classification"></a>

## TypeSafe Jev でマージ判定する

Jev は蒸留を置き換えず、candidate と既存 knowledge の `same`、`overlaps`、`different` 判定だけを担当します。
Jev が失敗した場合は、現在選択している Provider Adapter の分類へ戻ります。

API key は config や CLI argument に書きません。
`TYPESAFE_API_KEY` があればそれを使い、macOSでは未設定時に専用のキーチェーン項目へフォールバックします。
初回 setup で試す場合は同じ shell で key を非表示入力し、guided setup を実行します。

```console
read -s TYPESAFE_API_KEY
export TYPESAFE_API_KEY
repo-knowledge setup owner/repository
```

macOSで永続化する場合は、専用のキーチェーン項目へ保存します。
`-w` を最後の引数にして対話入力し、API key を process の引数へ含めないでください。

```console
security add-generic-password -U \
  -a default \
  -s com.tamat.repo-knowledge-mcp.typesafe-api-key \
  -w
unset TYPESAFE_API_KEY
```

キーチェーンのserviceは `com.tamat.repo-knowledge-mcp.typesafe-api-key`、accountは `default` 固定です。
Linuxでは環境変数を利用します。

Provider Adapter を有効にした後、Jev の質問に `Yes` と答えると次の設定になります。
setup 完了済みの repository では再実行しても設定の質問を繰り返しません。
既存 config の `mergeClassifier` を次の内容へ変更し、Provider Adapter とその cloud transmission が有効なこと、対象の `repoPolicies.<owner/name>.allowCloudMergeClassification` に拒否設定がないことを確認します。
他の repository、workspace mapping、trust 設定は保持し、変更後は `repo-knowledge doctor owner/repository` を実行して MCP server を再接続してください。

```json
{
  "mergeClassifier": {
    "mode": "jev",
    "allowCloudTransmission": true,
    "minimumSameConfidence": 0.9,
    "model": "jev-latest"
  }
}
```

Jev へ送るのは candidate と possible match の `rule`、`detail`、`scope`、`category`、`severity`、対応用 ID です。
raw review comment、diff hunk、evidence comment ID、ETag は Jev の request に含めません。
sensitive-content scanner が一致した場合は Jev を呼び出さず、既存 provider へも切り替えません。

`same` の信頼度が `minimumSameConfidence` 未満の場合、その candidate だけを現在の Provider Adapter で再判定します。
既定値は `0.9` です。
`overlaps` と `different` は新規または関連 knowledge として人間の review 対象に残るため、信頼度だけを理由に Provider Adapter へ再送しません。

SDK の送信先は `https://api.typesafe.ai`、model は config の値、log level は `off` に固定します。
`TYPESAFE_BASE_URL`、`TYPESAFE_DEFAULT_MODEL`、`TYPESAFE_LOG_LEVEL` はこの経路では採用しません。

repository 単位で拒否する場合は、global opt-in より次の設定を優先します。

```json
{
  "repoPolicies": {
    "owner/private-repository": {
      "allowCloudMergeClassification": false
    }
  }
}
```

MCP server で利用する場合、macOSでは同じユーザーのキーチェーン、Linuxではserver processの `TYPESAFE_API_KEY` が必要です。
credentialを変更した後は MCP client から server を再接続してください。

## host-assisted distillation を使う

host-assisted distillation は、接続中の Claude Code または Codex が使う host model へ一件ずつ job を渡します。
二つの同意 flag は global-only で、同じ storage の全 repository と将来追加する repository に適用されます。repository override はなく、適用範囲を分けるには storage を分離します。
Provider CLI は起動せず、`llm.mode` は `disabled` のままにします。

```json
{
  "llm": {
    "mode": "disabled",
    "allowCloudTransmission": false,
    "model": null
  },
  "hostAssistedDistillation": {
    "enabled": true,
    "allowReviewContentTransmission": true,
    "includeDiffHunk": false,
    "maxCharactersPerJob": 30000
  }
}
```

起動済みの MCP server には再接続し、変更した config を読み込ませてください。
その後、Claude Code または Codex へ次のように依頼します。

> repo-knowledge MCP の `prepare_distillation` でこの repository の pending job を一件取得し、返された schema に従って抽出と照合を行い、`submit_distillation` まで進めてください。

`prepare_distillation` は既定で一度に一件だけを lease します。
normalized comment、actor、path、output schema を host model へ渡します。
diff hunk は `includeDiffHunk: true` の場合だけ送信します。
extract 時の comment と diff、finalize 時の candidate と possible match は、MCP client へ返す前に Provider Adapter と同じ scanner で検査されます。

sensitive content が見つかった job は `reason: sensitive_content_detected` として blocked になります。
`sensitive_content_findings` に含まれるのは field path と kind だけです。
実在する credential は失効または rotate し、送信元から削除または伏せ字にしてから再同期してください。
false positive は元の文字列を書き換えるか、外部送信を無効のままにします。
scanner の pattern を弱めて回避しないでください。

## trusted-human rule の自動 active 化

guided setup は、観測した人間 reviewer を信頼候補として表示します。
明示確認なしに候補を `trustedActorIds` または `trustedLogins` へ追加しません。
未知 bot と外部 contributor は信頼候補から除外します。

`trust.autoActivateTrustedHuman` の既定値は `false` です。
有効にしても、次の条件をすべて満たす candidate だけが active になります。

- M2 pilot の判断が `go` である
- live quality gate が `pass` である
- operator-local eligibility と現在の trust policy digest が一致する
- thread が trusted human だけで構成されている
- severity が `should` または `consider` である

AI reviewer、未知 bot、外部 contributor、mixed trust、`must` candidate は review inbox に残ります。
判定手順と rollback は [trusted-human auto activation runbook](./trusted-human-auto-activation-runbook.md) を参照してください。

## 定期同期

`repo-knowledge sync` は保存済み checkpoint の直後から、更新された Pull Request だけを取り込みます。
初回は `--since` で開始境界を指定でき、以後は引数なしで増分同期を続けます。
保存済み checkpoint より厳密に古い `--since` を指定した履歴 replay も可能です。
checkpoint と同じ時刻または新しい時刻を指定すると、未同期 PR のスキップを防ぐため拒否されます。

同期は MCP server の中では動きません。OS の scheduler から CLI を起動して定期実行します。
登録は `schedule install` で行い、既定の間隔は 60 分です。

```console
# 確認だけ（ファイル作成も launchctl 呼び出しもしない）
repo-knowledge schedule install owner/repository --dry-run

# 30 分ごと、1 回あたり最大 200 PR
repo-knowledge schedule install owner/repository --interval 30 --max-prs 200

repo-knowledge schedule status
repo-knowledge schedule uninstall owner/repository
```

- macOS では `~/Library/LaunchAgents/io.github.tamat-llc.repo-knowledge.sync.<owner>.<name>.plist` を書き、`launchctl bootstrap gui/<uid>` で登録します。再実行すると同じ label の job を置き換えます
- plist には実行中の `node` と CLI の絶対パス、`gh` の directory を含む `PATH`、`REPO_KNOWLEDGE_HOME` が入ります。Node.js を更新して path が変わったら `schedule install` を再実行してください
- log は `REPO_KNOWLEDGE_HOME/logs/sync-<owner>.<name>.jsonl`（summary JSONL）と `.err.log`（diagnostic）に追記されます
- `npx` で起動した CLI は npm cache 内の path を指すため警告します。`npm install -g` した CLI から登録してください
- Linux では crontab を自動編集しません。`schedule install` は追加すべき行を stdout の JSON（`crontab_line`）と stderr に出力するので、`crontab -e` で追加してください。`schedule status` は `crontab -l` を読むだけです
- cron で表せる間隔は 60 の約数の分（5、10、15、20、30）か、24 の約数の時間です。それ以外は `SCHEDULE_INTERVAL_UNSUPPORTED`（exit 2）になります

同一 repository の同期は、CLI、scheduler、MCP の `sync_repo` のどれから起動しても同時に一つだけ実行されます。
先行 run が lock を持っている間に起動した run は何も変更せず、stdout に `{"reason":"SYNC_ALREADY_RUNNING","skipped":true}` を出して exit 75 で終わります。
次回の定期実行が続きから再開するため、対処は不要です。

最後の同期結果は `stats` で確認できます。

```console
repo-knowledge stats owner/repository | jq '.sync.last_success_at, .sync.last_run'
```

`last_success_at` は失敗した PR がなく完了した最後の run の終了時刻です。
`--max-prs` の上限到達などで `has_more` が `true` でも、run 自体は成功として扱います。残りは次回の run が処理します。

cron へ登録する前に、同じ OS user と環境変数で非対話実行を確認してください。

```console
gh auth status
repo-knowledge sync owner/repository </dev/null
echo "exit=$?"
```

15分ごとに同期し、summary JSONL と error log を分ける crontab 例です。

```crontab
MAILTO=ops@example.com
PATH=/opt/homebrew/bin:/usr/bin:/bin
*/15 * * * * repo-knowledge sync owner/repository </dev/null >> "$HOME/log/repo-knowledge-sync.jsonl" 2>> "$HOME/log/repo-knowledge-sync.err"; rc=$?; [ "$rc" -eq 0 ] || [ "$rc" -eq 75 ] || echo "repo-knowledge sync failed with exit $rc"
```

| exit | 意味 | 対処 |
| ---: | --- | --- |
| 0 | 発見した Pull Request をすべて同期。0件も正常 | 通知しない |
| 1 | 部分失敗、runtime error | 通知し、次回実行で再試行 |
| 2 | 引数または `--since` が不正 | 設定を修正 |
| 75 | 同じ repository の同期が実行中のため今回は skip（`SYNC_ALREADY_RUNNING`） | 通知しない。次回実行で再開 |

部分失敗時は最初に失敗した Pull Request で停止します。
checkpoint は最後に連続成功した Pull Request に留まるため、失敗より新しい Pull Request が先に取り込まれることはありません。

同期は列挙の開始時に GitHub のサーバー時刻（API 応答の `Date` ヘッダー）を読み、その 60 秒前を上限として固定します。それ以降に更新された Pull Request は次回実行へ繰り延べます（summary の `deferred`）。
ホストの時計は使わないため、時計がずれていても結果は変わりません。
列挙中に Pull Request が更新されても同期は失敗せず、更新後の `updatedAt` は必ず上限より後になるので、更新された Pull Request は次回取り込まれます。
サーバー時刻を読めない場合は Pull Request を読む前に `GITHUB_SERVER_TIME_UNAVAILABLE` で停止します。MCP の `sync_repo` はこれを `retryable: true` で返すため、`gh` の認証と接続を確認して同じ引数で再実行してください。
未同期の Pull Request が多いときは `--max-prs <n>`（MCP は `max_pull_requests`）で 1 回の処理件数を制限し、`discovered` が `ingested + unchanged` を超える間は再実行してください。
`deferred` だけが残る場合は即時に繰り返さず、次の定期実行か60秒以上待ってから再実行してください。
checkpoint は 1 件ごとに進むため、途中で中断しても欠落や重複なく再開します。

GitHub の更新順の並びは `updatedAt` と厳密には一致しないため、checkpoint よりさらに 7 日分古い Pull Request まで読み進めてから手元で並べ替えます。
走査中に repository が変化した場合と、上限より前の範囲で同じ Pull Request が異なる `updatedAt` で返った場合（GitHub 内部の時刻差でしか起きない不整合）は、結果を破棄して同じ checkpoint と上限で再試行します。
試行は初回を含めて最大 3 回です。
それでも整合しない場合、MCP の `sync_repo` は `PULL_REQUEST_LIST_CHANGED` を `retryable: true` で返すため、同じ引数で再実行してください。

境界規則、最小権限、lock contention、再試行は [sync cron 運用 runbook](./sync-cron-runbook.md) を参照してください。

## outcome とランキング

`get_rules` が返す rule `id` を使うと、MCP tool の `record_outcome` で利用結果を記録できます。
この操作は local canonical store へのみ書き込むため、Provider Adapter や host-assisted distillation の有効化は不要です。

### Codex と Claude Code から記録する

通常は tool を手で呼び出す必要はありません。
Codex または Claude Code に次のように依頼します。

> 変更前に repo-knowledge の `get_rules` を使い、作業結果を実際に確認できた rule だけ `record_outcome` で一度記録してください。

host が守る順序は次のとおりです。

1. 変更対象の `file_paths` と `task` を渡して `get_rules` を呼びます。
2. 返った rule を実装と検証に使い、適用可否または作業結果を確定します。
3. rule ID と安定した `event_key` を使い、観測済みの結果を `record_outcome` で一度記録します。
4. 通信結果が不明の場合は、`at` を含む初回 request 全体を変えずに再送します。
5. 必要に応じて `stats` で outcome 件数を確認します。

標準的な tool input は次の形です。

```json
{
  "repo": "owner/repository",
  "knowledge_id": "kn_01ARZ3NDEKTSV4RRFFQ69G5FAV",
  "outcome": "applied",
  "event_key": "codex:issue-347:implementation-result",
  "result_observed": true,
  "context": {
    "task_id": "issue-347",
    "file_paths": ["src/feature.ts"]
  },
  "note": "rule を適用し、typecheck と対象 test の成功を確認した",
  "at": "2026-08-23T01:23:45.000Z"
}
```

`event_key` は同じ作業結果で再利用できる値にします。
server は repository ID、knowledge ID、`event_key` から privacy-safe な `event_id` を決定的に導出します。
同じ request の retry は replay となり、カウントは増えません。
同じ `event_key` で `outcome`、`at`、`context`、`note` のいずれかを変えると、冪等性 conflict として拒否されます。
`event_id` を直接指定する旧経路も互換性のため使えますが、新しい host 連携では `event_key` を使ってください。
MCP tool では旧経路にも `result_observed: true`、`context`、`note` が必要で、観測契約を省略できません。

### 記録する結果の基準

| outcome | 記録する条件 |
| --- | --- |
| `applied` | rule を実際に実装または判断に適用し、その結果を test や完了状態で確認した |
| `violated` | 作成した差分、実行結果、またはレビューで rule 違反を実際に確認した |
| `not_applicable` | 対象を調べた結果、rule が現在の task に適用されないと判断できた |
| `false_positive` | 検索結果と file、task、実装内容を比較し、明らかな誤検出と確認した |

`get_rules` が rule を返しただけで `applied` を記録してはいけません。
作業が未完了の場合、結果を観測できない場合、pilot 用に成功件数を増やす場合も記録しません。
`event_key` 経路は `result_observed: true`、空でない `context`、結果を説明する `note` がそろわない要求を書き込み前に拒否します。

### privacy と誤記録

`record_outcome` は review comment、diff hunk、prompt を外部へ送信しません。
canonical event に保存されるのは、導出した event ID、knowledge ID、outcome、operator が渡した `context`、`note`、`at` です。
secret、credential、review comment 本文、不要なソースコードを `event_key`、`context`、`note` へ入れないでください。

現行 version の canonical outcome は append-only で、MCP からの取消・上書き tool はありません。
誤って記録した場合は、同じ `event_key` の内容を変えて再送したり、逆の outcome を作って相殺したりしないでください。
返った `event_id`、誤りの理由、影響した期間を local の作業記録に残し、pilot 集計や判定から除外します。
ランキング影響を除く必要がある場合は writer を停止し、store 全体を backup した上で、独立した保守作業として扱います。
稼働中の `events/outcomes.jsonl` を直接編集しないでください。

`violated` は上限付きで順位を上げます。
`applied` は三件以上の sample がある場合だけ順位へ反映します。
`not_applicable` と `false_positive` は上限付きで順位を下げます。
outcome がない rule の順位は outcome 導入前と同じです。

## 根拠のあるコード例

蒸留処理は、review thread に根拠がある場合だけ detail に構造化コード例を付けます。

- 生成例には `generated_example: true` を付ける
- 引用した evidence comment ID を記録する
- cited comment または diff hunk に存在する API、型、package 名だけを使う
- 根拠を確認できない場合はコード例を省略する

コード例は canonical Markdown に保存し、`get_knowledge` が `code_example` として返します。

## stats の読み方

`stats` は canonical snapshot、sync checkpoint、最後の sync run の記録（`sync/status.json`）から集計値を導出します。
同じ canonical state と request からは同じ response が得られ、集計自体は canonical data を変更しません。

```console
# 全期間の集計
repo-knowledge stats owner/repository

# 直近一週間の日次推移
repo-knowledge stats owner/repository --bucket day \
  --since 2026-08-01T00:00:00Z --until 2026-08-08T00:00:00Z

# cron 監視
repo-knowledge stats owner/repository | jq -e '.operations.failed_jobs == 0'

# 直近 2 時間に同期が成功しているか
repo-knowledge stats owner/repository |
  jq -e '.sync.last_success_at != null and (.sync.last_success_at | sub("\\.[0-9]+Z$"; "Z") | fromdate) > (now - 7200)'
```

| key | 意味 |
| --- | --- |
| `stats_schema_version` | 集計契約の version |
| `canonical_digest` | canonical state の識別子 |
| `conversations` | 会話由来のナレッジの件数（`knowledge`）、保留の件数（`held`）、active な根拠のセッション数とプロジェクト数の `human_tier` 別の内訳（`by_human_tier`）。集計期間によらず現在の状態を返す。会話由来のナレッジも根拠もなければ省く |
| `knowledge` | status、category、severity ごとの knowledge 件数 |
| `evidence` | 指定期間の evidence 件数と source |
| `outcomes` | 指定期間の outcome 件数 |
| `jobs` | 現在の distillation job 件数 |
| `sync.last_checkpoint` | 最後に保存した sync cursor |
| `sync.last_success_at` | 失敗なく完了した最後の sync run の終了時刻。未実行なら `null` |
| `sync.last_run` | 最後の sync run の `outcome`（`succeeded`、`partial_failure`、`failed`）、`started_at`、`finished_at`、`error_code`、`has_more`、`consecutive_failures` |
| `operations` | pending job、failed job、最終 checkpoint 時刻、最終成功同期時刻（`last_sync_success_at`） |
| `buckets` | `--bucket day` で返す UTC 日次集計 |

`since` と `until` は offset 付き ISO 8601 で指定し、半開区間 `[since, until)` として扱います。
`--bucket day` では両方の指定が必要で、366 UTC 日を超える window を拒否します。

exit code は、成功が0、read failure が1、usage error が2です。
空 repository と期間内 data がない場合は zero stats を返して正常終了します。

## quality gate

抽出、分類、merge、検索の品質は、匿名化 corpus と記録済み provider prediction から再計算します。
通常の quality gate は network と provider login を使いません。
同梱 threshold の `source` は `fixture_replay` です。
gate の成功は記録済み fixture の回帰検証を意味し、実 provider の現在の精度や、レビュー工数の削減を証明しません。
trusted-human auto activation の前提となる live measurement は別途必要です。

次の開発用 command は source checkout のルートで実行します。npm の公開 package には評価 fixture を含めません。

```console
npm run golden
npm run quality:gate
```

| exit | `status` | 意味 |
| ---: | --- | --- |
| 0 | `pass` | 全指標が下限以上で、fixture drift がない |
| 1 | `metric_failure` | 一つ以上の指標が下限未満 |
| 2 | `integrity_failure` | 入力、digest、schema、fixture の整合性に失敗 |

prompt、schema、trust policy を変更した場合は、記録済み prediction から baseline を再生成します。

```console
npm run golden:baseline:replay
npm run quality:gate
```

どちらの command も、PR 蒸留の検証に続けて会話ログの蒸留の検証を実行します。
会話用の記録済み応答は手書きの合成データで、実 provider の品質を示しません。
会話用の baseline は `npm run golden:conversation:replay` で再生成します。

実 provider を使う測定と threshold 更新は [provider golden baseline 測定 runbook](./golden-baseline-runbook.md) に従ってください。

<a id="conversation-data"></a>

## 会話データの管理

会話ログ蒸留（[設計書](../design/conversation-log-distillation.md)）の取り込み先は、canonical store とは別の会話データ領域 `~/.repo-knowledge/conversations/` です。
取り込みは[会話ログの取り込み](#conversation-ingest)、この領域の確認・削除・鍵の作り直しは下の command で行います。
発言のクラスタ化と蒸留 job の作成は[会話ログの蒸留 job](#conversation-distill)の `distill-conversations` で行います。job の処理（モデルによる蒸留）とルール候補の作成は、[provider での処理](#conversation-provider)か [host-assisted での処理](#conversation-host-assisted)で行います。

設定は `~/.repo-knowledge/conversation-distillation.json` に置きます。
ファイルがなければ会話の取り込みは無効です。
symlink は拒否します。group や others に何らかの権限（読み・書き・実行）がある場合は、取り込みが設定を読み込むときに 600 に矯正します（`--dry-run` は矯正しません）。`conversations status` は権限を報告するだけで、変更しません。
`repo-knowledge setup` の最後に、Claude Code と Codex のログを取り込むかを尋ねます（既定はどちらも取り込まない）。どちらかを選ぶとこのファイルを作成します。ファイルがすでにある場合は尋ねず、上書きもしません。
書き込みに失敗しても setup は最後まで進み、取り込みが無効のままか、有効になった可能性があるかを通知します。後者の場合は `conversations status` で確かめてください。
会話の取り込みが有効で、`llm.mode` の provider に会話内容を送る同意がまだない場合は、続けてその同意を尋ねます（既定は同意しない）。詳細は[provider での処理](#conversation-provider)を参照してください。

```json
{
  "schemaVersion": 1,
  "enabled": true,
  "sources": { "claudeCode": { "enabled": true }, "codex": { "enabled": false } },
  "retentionDays": 90,
  "redactTerms": ["社内コード名"],
  "excludeProjects": ["owner/private-repo", "/Users/me/secret-project"]
}
```

- `retentionDays` を過ぎた発話は、取り込みの開始時に本文を消し、削除条件の照合に必要な値だけを残します。`null`（既定）は無期限です。
- `redactTerms` は保存前に置換する語です。秘密情報の既定パターンに加えて適用されます。
  語を変えても効くのは新しい取り込みだけです。保存済みの発言に効かせるには `conversations reset-key` で取り込み直します。
- `excludeProjects` は `owner/name` または `/` から始まる path prefix です。一致するプロジェクトの発言は取り込みません。除外を設定すると、cwd のない Codex の `history.jsonl` の発言もスキップします。Codex の会話ファイルは引き続き取り込み対象です。`owner/name` も path も大文字小文字を区別せずに照合します。

| command | 用途 |
| --- | --- |
| `conversations status [--json]` | 設定の要約、保存件数、クラスタ数（`clusters`）、状態ごとの会話 job 数（`jobs`。読めないストアがあれば `null` にし、`jobs_error` にそのストアの `store_id` とエラーコードを出す。リポジトリの登録簿が読めずストアを列挙できない場合の `store_id` は `null`）、全ストアの会話由来のナレッジと保留の件数、`human_tier` 別の内訳（`knowledge`。設定かストアを読めなければ `null`）、取り込み統計、プロジェクトの解決状況、鍵の状態、警告を JSON で出力する。発言本文は出力しない |
| `conversations purge --session <id>` | 指定 session の発言を削除する |
| `conversations purge --before <iso>` | 指定時刻より前の発言を削除する |
| `conversations purge --source <claude-code\|codex>` | 指定 source の発言を削除する |
| `conversations purge --project <owner/name\|path>` | 指定 repository または path 配下の発言を削除する |
| `conversations purge --resume` | 中断した purge を最後まで実行する。条件は追加しない |
| `conversations reset-key [--restart]` | HMAC 鍵を作り直し、保存済みの発言、episode、checkpoint、route cache を破棄する |

`purge` の条件は一度に一つだけ指定します。
`--yes` を付けずに実行すると、削除の前に条件と、その時点で一致する発言と期限切れ tombstone の件数を表示して確認します。
件数には、保存済みの削除条件と中断した purge に一致するものも含みます。
件数は確認の前に数えるため、確認の間に取り込みが入ると実際の削除件数と変わることがあります。実際に削除した件数は結果の JSON の `removed_utterances` と `removed_tombstones` で確認してください。
削除条件は `purge-filters.json` に保存され、以後の取り込みでも同じ条件の発言は保存されません。
`reset-key` も削除条件を保持するので、次回の取り込みで source を読み直しても削除済みの発言は戻りません。
`reset-key` の後に戻るのは、元のログがまだ残っている発言だけです。ログが消えた期間の発言は戻りません。

削除条件を取り消すコマンドはありません。
未来の時刻を `--before` に指定すると以後の取り込みがすべて止まり、`--project /` を指定するとプロジェクトのパスを持つ発言の取り込みがすべて止まります。
条件は `~/.repo-knowledge/conversations/purge-filters.json` の `filters` に並んでいます（`conversations status` は件数だけを表示します）。
保存するときに正規化するので、時刻は UTC のミリ秒（`2026-01-01T00:00:00.000Z`）、`owner/name` は小文字、パスは `..` や末尾の `/` を除いた形で記録されます。
取り消す場合は、取り込みや purge を実行していないときに、そのファイルから該当する要素を消します。
`copies` の要素は、リンク経由で消したコピーの記録なので消さないでください。

`purge` と `reset-key` はデータを削除するため、実 TTY で確認するか `--yes` を指定します。
確認を断ると `{"confirmed":false}` を出力し、何も変更しません。
処理が中断した場合、次回の実行が進捗ファイル（`purge-progress.json`、`reset-pending.json`）から続きを再開します。
`reset-key` の中断後に新しい鍵が失われた場合だけ、`--restart` で最初からやり直します。
purge は最後の段（`jobs_failed`）で、削除した発言を入力に持つ未完了の会話 job を失敗にします。`reset-key` も、古い鍵で作った未完了の会話 job を失敗にします。
purge や `reset-key` が中断している間、`distill-conversations` は `CONVERSATION_PURGE_PENDING` または `CONVERSATION_RESET_PENDING` で止まります。先に `conversations purge --resume` か `reset-key` を最後まで実行してください。
パスを条件にした purge が条件の保存の段（`filter_saved`）で中断し、保存済みの発言が残ったまま古い `local.key` を失った場合、`reset-key` は止まります（それより後の段で中断した purge は、控えた ID で片付けて先へ進みます）。リンクでつながったコピーを古い鍵なしでは探せないためです。`local.key` を戻して再実行するか、そのコピーの追跡を諦めて `purge-progress.json` を削除してから再実行します。削除条件そのものは保存済みで、以後の取り込みにも適用されます。

`local.key` が、保存済みの発言を取り込んだときと別の鍵（バックアップから戻したものなど）に入れ替わっている場合、パスを条件にした purge は `CONVERSATION_KEY_MISMATCH` で止まり、条件の保存も削除もしません。元の鍵を戻して再実行するか、`reset-key` で保存済みの発言を破棄します。二つの鍵で保存した発言が混ざっている場合は、`reset-key` だけで解消できます。`--session` や `--before` など、パスを使わない条件の purge は鍵に関係なく動きます。

鍵ファイル `local.key` が symlink の場合、group や others に何らかの権限がある場合、他のユーザーが所有している場合は使いません。
例外は `reset-key` が中断中のパス purge を片付けるときだけです。直後に捨てる古い鍵なので、権限や所有者に問題があっても読めれば照合に使います（symlink は使いません）。
`repo-knowledge doctor` の `conversations.store` が状態と対処方法を表示します。
会話データ領域の directory は mode 700、file は mode 600 で作成します。

`utterances.jsonl` に壊れた行があると、purge は `CONVERSATION_DATA_CORRUPT` で止まります。新しい条件を指定した purge だった場合は `purge-progress.json` が残ります（`--resume` や保存済みの条件の再指定では新しく作られません。前の失敗で残ったものはそのまま残ります）。
この状態では、中断した purge を先に片付けようとする `reset-key` も同じエラーで止まります。
保存済みの発言を作り直してよい場合は、`purge-progress.json` を消してから `reset-key` を実行します。
条件は purge の 2 段目で保存済みなので、消しても以後の取り込みには適用されます。

<a id="conversation-ingest"></a>

### 会話ログの取り込み

`repo-knowledge ingest-conversations` は、設定で有効にした source のログをローカルで読み、修正の兆候（否定や訂正の語、「今後は」などの将来への指示、中断や拒否の直後、繰り返しの指示）がある人の発言だけを、マスクしてから `utterances.jsonl` に保存します。
ネットワーク、`gh`、LLM は使いません。結果は件数だけの JSON で、発言本文やパスは出力しません。

| source | 読むファイル |
| --- | --- |
| Claude Code（`sources.claudeCode.home`、既定 `~/.claude`） | `history.jsonl` と `projects/*/*.jsonl`。subagent の会話ファイルは開かない |
| Codex（`sources.codex.home`、既定 `~/.codex`） | `history.jsonl` と `sessions/**/*.jsonl` |

- 取り込まないもの: ツール結果、`<system-reminder>` などの注入テキスト、slash command、自動化テンプレート（`automationPatterns` で追加）、SDK や `codex exec` からの発言（`sdkAllowlist` に一致したものは人間度 `medium` で取り込む）、repo-knowledge 自身が一時ディレクトリで動かした会話。
- シンボリックリンク: source のホームと利用者のホームの外を指すリンクはたどりません。開いたファイルの実体がホームの外にある場合（途中のディレクトリが外へのリンクに差し替えられた場合を含む）は読みません。Linux では `/proc/self/fd` で開いたファイルそのものを確かめます。`/proc` がない環境（macOS など）での残存リスクは、[設計書のセキュリティ](../design/conversation-log-distillation.md#cd-security)に記載しています。
- 人間度: 委託文や他エージェントの報告の形式、直前の出力から 5 秒未満の長文、セッション冒頭からの同じ形式、未知の起点は人間度を下げます（`high`、`medium`、`low`）。
- 貼り付け: `<pasted_content>`、ログ行が大半の段落、長い発言の長い段落は貼り付けとして 300 字に切り詰め、兆候の判定に使いません。
- 文脈: 直前のアシスタント発言をマスクしてから先頭 500 字まで保存します（`assistantContext.enabled: false` で保存しない）。
- 重複: 同じメッセージ、10 分以内の同じ発言の再送、history と会話ファイルの同じ発言は一件にまとめます。先に history の写しを保存していた場合は、会話ファイル側を残して `superseded` で結びます。保持期限（`retentionDays`）を過ぎた保存済みの発言は、照合に使いません。
- セッション ID のない history は、プロジェクトごとに 2 時間の無操作で区切った擬似セッションにまとめます。
- 増分: ファイルごとの位置を `checkpoints.json` に記録し、追記分だけを読みます。書きかけの最後の行は次回に読み、縮んだり置き換えられたりしたファイルは最初から読み直します。読み取りエラーや MCP の時間切れで途中で止まったファイルは、次回その位置から読み直します。`--since` は取り込む発言の時刻を絞るだけで、読んだ位置は進みます。
- 消えたログ: 一覧から消えたファイルの位置は記録から外します。ホームやその下のディレクトリが一時的に読めない間は、そのソースの位置をすべて残し、読めるようになった後にその位置から読み直します。
- 試し実行: `--dry-run` の件数は目安です。同じ実行での cwd の解決し直しによる付け替えと除外を、重複の判定に反映しません。

プロジェクトは git の origin（削除された `.claude/worktrees/<name>` は元のリポジトリ）、`workspaceMappings` の最長一致、前回の解決結果の順に解決します。削除された Codex の worktree は、`workspaceMappings` または前回の解決結果から特定できる場合に解決します。
登録済みなら `repository`、origin はあるが未登録なら `unregistered`、origin のないディレクトリなら `no_repository`、cwd が消えていて解決できなければ `unresolved` です。
git が答えられなかった場合（タイムアウト、所有者の不一致や権限のエラー）も `unresolved` として保留し、次回の取り込みで解決し直します。
登録済みの複数のリポジトリが同じ名前（現在の名前と別のリポジトリの旧名）を持つ場合は、どちらにも割り当てずに `unregistered` として保留します。
`conversations status` の `projects` は、未登録リポジトリの名前と保留中の件数、`unresolved` の件数と代表的なパスの接頭辞（マスク後）、`setup` での登録と `workspaceMappings` での対応付けの案内を表示します。
複数のリポジトリに当てはまる名前には `ambiguous: true` を付け、どちらかの登録か旧名を外す案内を表示します。
未登録や未解決の発言は、登録や対応付けの後の取り込みで解決し直します。
既知の制約: 保存済みの発言は cwd を大文字小文字を区別しない形でしか持ちません。大文字小文字を区別するファイルシステムで大文字小文字だけが異なる cwd があり、`route-cache.json` が失われた後に保留中の発言を解決し直すと、もう片方の cwd の結果で付け替えたり、`excludeProjects` に一致して消したりすることがあります。
ファイルごとに未知の形式の行が 5% を超えると、`conversations status` と `doctor` が `CONVERSATION_SOURCE_FORMAT_UNKNOWN` で警告します。

定期実行するには、同期の定期実行に `--ingest-conversations` を付けます。設定ファイルがなければ何もしません。取り込みロックの待機が時間切れになると、`CONVERSATION_INGEST_ALREADY_RUNNING` を理由に取り込みをスキップし、同期結果の終了コードを返します。

```console
repo-knowledge schedule install owner/repository --ingest-conversations
```

MCP client から取り込む場合は `serve --allow-conversation-ingest` で起動します。
`ingest_conversations` tool は `dry_run` だけを受け取り（source、パス、期間は指定できない）、件数だけを返します。
実行間隔の下限は 15 分で、`dry_run` や同時の呼び出しも数えます。下限より早い呼び出しは `rate_limited` と再試行の時刻を返します。
フラグなしで起動した server は、この tool を一覧に出しません。

<a id="conversation-distill"></a>

### 会話ログの蒸留 job

`repo-knowledge distill-conversations` は、取り込んだ発言から蒸留 job を作ります。job の作成はローカルだけで行います。会話内容の送信に同意していれば、続けて [provider での処理](#conversation-provider)まで行います。同意がなければ何も送信せず、job は [host-assisted での処理](#conversation-host-assisted)で処理できます。

1. 同じセッションで 10 分以内（ちょうど 10 分を含む）に続いた発言を一つのエピソードにまとめます。保存済みのエピソードは後から広げないため、`distill-conversations` の実行後に届いた発言は、直前の発言から 10 分以内でも新しいエピソードになります（`--plan` はエピソードを保存しません）。
2. エピソードの文字 3-gram の Jaccard 係数が 0.35 以上なら同じクラスタに入れます（コード、URL、パス、`[REDACTED]` は比較から除きます）。新しいエピソードは、まず保存済みのエピソードと比べ、0.35 以上のものがあれば最も近いもののクラスタに入れます。残ったエピソードどうしを比べ、0.35 以上でつながるものを一つの新しいクラスタにします。そのため、新しいエピソードどうしが 0.35 以上でも、一方だけが既存のクラスタに入った場合は別のクラスタになります。割り当ては `conversations/episodes.jsonl` に追記し、既存のクラスタは作り直しません。
3. 次の閾値を満たすクラスタに job を作ります。

| 保存先 | 条件 |
| --- | --- |
| リポジトリのストア | メンバーがすべて同じ登録済みリポジトリで、`thresholds.repository.minSessions`（既定 2）以上のセッション。1 セッションでも「今後は」などの将来への指示と、拒否の直後か繰り返しの指示がそろえば作る。どちらの場合も実セッションの発言が 1 件以上必要で、擬似セッションだけでは作らない |
| global ストア | `thresholds.global.minProjects`（既定 2）以上のプロジェクトにまたがり `thresholds.global.minSessions`（既定 3）以上のセッション、または全員がリポジトリのないディレクトリで `thresholds.noRepository.minSessions`（既定 3）以上のセッション |

- `unresolved`、`unregistered`、後から `excludeProjects` に加えたプロジェクトの発言、`config.json` の `repoPolicies` で `allowCloudTransmission: false` にしたリポジトリの発言は、job の入力に入れません。
- 擬似セッション（セッション ID のない history）の発言は、同じプロジェクトの実セッションの発言と 10 分以内なら数えません。
- 入力、マスクと検出器の版、設定から distillation key を求め、同じ key の job は作り直しません。前回の job が失敗していて再試行の上限（JSON 検証の再試行 1 回、または lease 3 回）に達していなければ、その job を再試行に戻します。purge や `reset-key` で失敗にした job は、上限に達していなくても同じ key では再試行しません（入力が変わって key が変われば新しい job を作ります）。
- `--plan` は何も書き込まずに計画だけを出力します。`--limit` を超えた分と、`--store` や `--repo` の対象外のストアに作る分は `deferred` に数え、次回に回します。
- 出力は件数と、job ごとのクラスタ ID（`cluster_id`）、job ID（`job_id`。`--plan` では、`action: "create"` の job は `null`、`action: "retry"` の job は再試行に戻す既存の job ID）、発言数（`members`）、保存先のストア（`store_id`。リポジトリのストアならその `repo_id`、global ストアなら `rk:global`）、作成か再試行か（`action`: `create` \| `retry`）、理由（`reason`: `first` \| `new_evidence` \| `unfinished_end`）だけの JSON です。`store_id` はリポジトリを特定できる識別子なので、出力を共有するときは注意してください。発言本文、セッション ID、パスは出力しません。job のレコードはストアの `events/conversation_distillation.jsonl` に保存します。セッションはローカルの鍵による HMAC だけを持ちます。プロジェクトは、登録済みリポジトリなら `repo_id`、リポジトリのないディレクトリならパスの HMAC から作ったハッシュ（`prj_` で始まる）を持ち、生のパスは持ちません。

<a id="conversation-provider"></a>

### provider での処理

次の設定がすべてそろっている場合だけ、`distill-conversations` は会話内容を `llm.mode` の provider（`claude`、`codex`、`grok` の CLI）に送ります。
review content の送信の同意（`allowCloudTransmission`）では、会話内容は送りません。

| ファイル | 設定 |
| --- | --- |
| `conversation-distillation.json` | `enabled: true` |
| `conversation-distillation.json` | `provider.allowConversationContentTransmission: true` |
| `conversation-distillation.json` | `provider.consentedMode` が現在の `llm.mode` と同じ値 |
| `config.json` | `llm.mode` が `disabled` 以外 |

`repo-knowledge setup` は、ログの出所（Claude Code、Codex）と送信先の provider を並べて示してから、この同意を尋ねます。`llm.mode` を変えると同意は無効になり、setup をもう一度実行するか `consentedMode` を書き換えるまで送りません。
設定は送信のたびに読み直すため、実行の途中で同意を取り消すと次の送信から止まります。

- 送るもの: マスク済みの発言、発言から作ったルール候補とラベル、候補と比べる既存ナレッジです。プロジェクトとセッションは `project-1` のような別名に置き換えます。既定では、直前のアシスタント発言の先頭 500 字（マスク後）も文脈として送ります。送りたくない場合は `assistantContext.enabled` を `false` にします。
- 送らないもの: `repoPolicies` で `allowCloudTransmission: false` にしたリポジトリ、`excludeProjects`、未登録のリポジトリ、解決できないプロジェクトの発言と、それらから作ったラベルです。
- 上限: 1 job は文脈を含めて 20,000 字までで、超える分は古い発言の文脈から落とします。1 回の実行で送る job は `--limit`（既定 20）までで、下の統合の job も数えます。残りは次回に送ります。既存ナレッジとの照合は同じ job の続きとして数え、上限には加えません。
- 結果のルールは常に `proposed` で、人のレビューを経ます。

閾値に届かないクラスタは、言い換えのために分かれていることがあります。provider はそれぞれのクラスタに好みを表す短い英語のラベルを付け、新しいラベルをほかのラベルと比べます。同じラベルになったクラスタはローカルで束ね、閾値を判定し直します。
この統合は、対象をすべてのストアにした実行（`--store` と `--repo` を指定しない）でだけ行い、次のどれかで始まります。

- ラベルのないクラスタが 10 件以上ある
- 最も古いラベルのないクラスタの発言が 7 日以上前のものである
- 前回までの実行で送れなかったか失敗したクラスタがある
- `--group-pending` を指定し、ラベルのないクラスタが 1 件以上ある

まだ比べていないラベルがあれば、これらの条件に関係なく比べます。
統合の記録は `conversations/grouping-runs.jsonl` に残します。purge は、削除した発言から作ったラベルの文字列をこのファイルから消します。既に束ねたクラスタは元に戻しません。

1 回の実行で送る数の上限のうち、半分までを統合に先に使います（`--limit 1` では蒸留できる job を先に送ります）。
統合の要求が時間切れなどで失敗した場合は、その実行の統合だけを打ち切り、蒸留は続けます。

出力の JSON の `provider` に結果が入ります。発言本文、ラベル、ルールの文は出力しません。

| `provider.state` | 意味 |
| --- | --- |
| `disabled` | 送信の設定が足りない。`missing_settings` に足りない設定の名前を示す。job は作る |
| `planned` | `--plan`。何も送らず、書き込まない |
| `busy` | 別の `distill-conversations` が送信中。job だけを作る |
| `completed` | 終了した。`jobs` に job ごとの結果、`grouping` に統合の件数を示す |
| `stopped` | provider の認証切れや同意の取り消しで途中で止まった。`stopped_by` に理由を示し、終了コードは 1 になる。送れなかった job は次回に処理する。認証切れ、設定の不備、同意の取り消しで失敗した分は、job の再試行の上限に数えない |

送る字数は、送る直前に `conversations status` の `transmitted_characters.provider` に加算します。加算した後に送信を止めた分も含みます。

<a id="conversation-host-assisted"></a>

### host-assisted での処理

`repo-knowledge serve --allow-conversation-distillation` で起動した MCP server だけが、`prepare_conversation_distillation` と `submit_conversation_distillation` を公開します。フラグがなければ tool 一覧は変わりません。フラグがあっても、`conversation-distillation.json` で `enabled`、`hostAssisted.enabled`、`hostAssisted.allowConversationContentTransmission`（global ストアには `hostAssisted.allowGlobalStore` も）を有効にしていなければ、prepare は `disabled` と足りない設定を返し、何も送りません。

`hostAssisted.allowGlobalStore` を有効にすると、複数のプロジェクトの発言に加えて、照合の材料として他のリポジトリのストアにある active と proposed のルール本文も、現在のエージェントのコンテキストに渡ります。リポジトリの job でも、照合の材料として global ストアのルール本文（未承認の proposed を含む）が渡ります。無効な間は、どちらも渡しません。この範囲を許容できる場合だけ有効にしてください。

1. `prepare_conversation_distillation`（`limit` は 1 から 3、既定 1）が job を lease し、マスク済みの発言（設定が有効なら直前のアシスタント発言の文脈も）を返します。1 job の送信量は 8,000 字までで、超える分は古い発言の文脈から、次に古い発言から落とします。送信を拒否したリポジトリ、除外したプロジェクト、未登録のリポジトリの発言は入れません。返した字数は `conversations status` の `transmitted_characters.host_assisted` に加算します。purge、取り込み、`reset-key` の実行中は、それが終わるまで待ちます（lock を待ちきれない場合は再試行できるエラーを返します）。purge が条件を保存した後の prepare は、その条件に当たる発言を含む job を返しません。global ストアの job は `store: "global"` を指定したときだけ返します。`store` を省くと、`repo` や `workspace_path`（どちらもなければ server の起動時に決まったリポジトリ）で解決したリポジトリのストアだけを対象にするため、`hostAssisted.allowGlobalStore` を有効にしていても global の job は返りません。
2. エージェントが返された instructions と output schema に従って候補を作り、`submit_conversation_distillation`（`phase: "extract"`）で送ります。ローカル検証（その lease の prepare で返していない発言 ID、文脈だけを根拠にした候補、貼り付けだけの根拠、global での固有名やパス、危険な操作、送信前の検査で見つかる機密情報）に通らない候補は捨てます。server を再起動すると、再起動前に prepare した extract の submit は `STALE_LEASE` になります。lease の期限が切れてから prepare し直してください。
3. 候補が残ると `merge_decision_required` と既存ナレッジの候補が返ります。既存ナレッジの候補に送信前の検査で見つかる機密情報があれば、それを返さずに job を失敗にし、`SENSITIVE_CONTENT_DETECTED` を返します（lease し直した finalize の prepare では `blocked_jobs` の `sensitive_content_detected`）。候補ごとに `different`、`overlaps`、`same`、`contradicts` を決め、`phase: "finalize"` で送ります。新しいルールは常に `proposed` で、active なルールは書き換えず、変更提案（revision proposal）として review に出します。既存ナレッジの候補には、[別のストアのルール](#cross-store-conflicts)も入ります。候補を出したルールが prepare や extract の後に変わっていれば、finalize は `CONVERSATION_MATCH_SET_CHANGED` になります。照合する別のストアを読めない場合は `CONVERSATION_REMOTE_STORE_UNREADABLE` になります。リポジトリの job では `repo-knowledge doctor` の `global.canonical`、global の job では発言元のリポジトリごとの `repo-knowledge doctor owner/repository` で原因を確かめ、lease の期限内なら同じ request を再送し、切れていれば prepare し直してください。lease し直した finalize の prepare では、その job だけが `blocked_jobs` の `remote_store_unreadable` になり、lease の期限が切れた後の prepare で再び対象になります。
4. 同じ `submission_id` の再送は確定済みの結果を返します。purge の条件に当たった発言を含む job の submit は、どちらの場合も候補を一つも確定しません。purge が条件を保存したが終わっていない間（lease が有効なまま）は、submit が job を `superseded_context` で終わらせます。extract ではこの結果を receipt に残すため再送でも同じ結果が返りますが、finalize では receipt を書かないため、再送は `STALE_LEASE` になります。purge が終わった後は job がすでに failed になっているため、submit は lease の検査で `STALE_LEASE` を返します。`reset-key` の途中では prepare と submit を拒否します。

`doctor` と `conversations status` は、鍵がないのに active な会話 evidence がある場合と、別の鍵の世代の evidence がある場合に警告し、`conversations reset-key` を案内します。読めないストアがあっても残りのストアは照合を続け、そのストアを照合できなかったことも警告します。`doctor` では、どのストアが読めないかを `doctor owner/repository` で確かめるよう案内します。

<a id="cross-store-conflicts"></a>

### リポジトリと global の矛盾

会話から作ったルールは、別のストアのルールとも照合します。リポジトリの job は global ストアと、global の job は発言が含まれる登録済みリポジトリ（発言の多い順に最大 5 件）と照合します。同じ趣旨や逆向きの関係は job のストアに記録し、相手のストアは書き換えません。host-assisted では、`hostAssisted.allowGlobalStore` を有効にした場合だけ照合します。`distill-conversations` で provider を使う場合は、別のストアのルールを照合せず、provider にも送りません（`hostAssisted.allowGlobalStore` は現在のエージェントに渡すことへの同意で、外部の provider への送信の同意ではないためです）。照合しない間は逆向きでも矛盾として記録されず、`get_rules` は両方を返すことがあります。

`get_rules` は、返すリポジトリのルールと逆向きと記録された global のルールを返しません。両方が active の場合だけで、どちらが新しいかは問いません。除いた件数は `suppressed_global_count` に出ます（なければ省きます）。リポジトリのルールが file や task に一致しない場合や `limit` で返らない場合は、global のルールを除きません。

矛盾の記録は、どちらかのルールを後から編集して逆向きでなくなっても残り、両方が active の間は global のルールを返しません（既知の制限）。返すようにするには、どちらかを deprecate し、必要なら新しいルールとして追加し直してください。

`repoPolicies` で送信を拒否したリポジトリのルールは照合に使いません。そのため、global のルールと逆向きでも矛盾として記録されず、`get_rules` は両方を返します。該当するリポジトリがあれば、review にもその旨を表示します。

<a id="conversation-review"></a>

### 会話由来の候補の確認

会話から作った候補は、既存の候補と同じく `repo-knowledge review` で承認、却下、編集します。global ストアの候補は `repo-knowledge review --global` で確認します。承認するまで `get_rules` は返しません。

根拠が閾値（[会話ログの蒸留 job](#conversation-distill) の表と同じ）に届かない候補は保留とし、review に出しません。purge で根拠が減った場合などに起きます。根拠が増えるか `thresholds` を下げると、reindex をしなくても次の review から出ます。保留の件数は `stats` の `conversations.held` で、内容は `list --status proposed` で確認できます。

| 表示 | 意味 |
| --- | --- |
| `Conversation evidence` | 根拠のセッション数とプロジェクト数、期間。`human` は人の発言、`sdk_allowlisted` は `sdkAllowlist` で許可した経路の発言 |
| `No human utterance supports this` | すべての根拠が `sdkAllowlist` 経由で、人の発言がない |
| `User` / `Assistant` | 根拠の発言と、その直前のアシスタント発言（それぞれ先頭の 500 字まで） |
| `Deleted` | purge などで発言を削除した。根拠として数えない |
| `Expired` | `retentionDays` を過ぎて発言が消えた。根拠としては数える |
| `Unavailable` | 会話データを読めない。続くエラーコードを `conversations status` か `doctor` で確認する |
| `Recommended: hook` | 拒否の直後の指示が二回以上あり、文章のルールだけでは守られない可能性がある |
| `WARNING: conflicts with …` | 逆向きのルールがある。根拠が新しい方を `recommended` に示す |
| `Counterpart not found` | 記録された相手のルールかストアが見つからない |
| `Existing rules of the same cluster` | 同じ話題の以前の job が作ったルール |

発言と文脈を必ず読み、身に覚えのないものがあれば承認しないでください。ログファイルに書き込める別のプログラムが、利用者の発言を装うことがあるためです。

global のルールの方が新しい矛盾では、`[d]eprecate the repository rule` を選ぶと、リポジトリのルールを `deprecated` にできます。選ばなければ何も変わらず、`get_rules` はリポジトリのルールを返し続けます。active なリポジトリのルールは候補ではないため、この操作は `review --global` で global のルールを承認する前に選んでください。

### 多めにマスクされるもの

マスクは漏れを防ぐことを優先するため、秘密情報でないものも置換されることがあります。

- `password`、`token`、`secret` などを含むキー名への代入は、短い値でも置換します。会話に貼ったコードの `const token = getToken()` や `password: string` も、値の部分が `[REDACTED]` になります。
  `PWD=/tmp/work` や `token_count: 5` のように、秘密でない値を持つキー名も対象です。比較や矢印（`token == null`、`token := f()`、`password => …`）と、次の行に続く YAML の入れ子（`secret:` の下のキー）は対象外です。
- コマンド引数の規則は、同じ形の別の意味の引数も置換します。`docker run -u 1000:1000` や `sort -u a:b` の `:` より後、`mysql -h host -port 3306` の `-p` より後が `[REDACTED]` になります。
- `npm-`、`hf_`、`pypi-` などの接頭辞で始まり、数字を含む 8 文字以上の名前（`npm-run-all2`、`hf_hub_download_v2`、`pypi-publish1`）はトークンとして置換します。
- `/users/42` のように `/users/` や `/home/` で始まる Web のパスも、ホームディレクトリと区別できないため `~` に置き換えます。
- 符号化ディレクトリ名の規則は大文字小文字を区別しないため、`-Users-are-happy` のような箇条書きや `-home-dir` のようなフラグも、`-Users-` や `-home-` の後の語が `[REDACTED]` になります。
- 秘密鍵ブロックの BEGIN 行（`-----BEGIN PGP PRIVATE KEY BLOCK-----` など）に対応する END 行がない場合、BEGIN 行から本文の最後までを置換します。BEGIN 行に触れただけの文でも、それ以降は残りません。
- `redactTerms` の照合は大文字小文字の差を畳み込むため、トルコ語の点のない `ı` と `I` のように、通常は区別する文字どうしも一致します。

### マスクされないもの

マスクは既知の形の秘密情報とユーザー名を含むパスを対象にしており、次のものは残ることがあります。
残したくない語は `redactTerms` に登録してください。

- `password:` のようにキー名で行が終わり、値だけを次の行に書いたもの（`password:\n  hunter2` の `hunter2`）。YAML の入れ子のキーを壊さないよう、値は区切りと同じ行にあるものだけを対象にしているためです
- `password`、`token`、`secret`、`pwd`、`api_key`、`private_key` などを含まないキー名への代入（`pin=1234` など）と、これらの語の直後に `_` や `-` を挟まず文字が続くキー名への代入。`password`、`passwd`、`secret`、`token`、`api_key` の場合は 16 文字未満の値だけが残り（`tokens=abc`、`passwordHash=x`、`secretKey=abc`）、`pwd`、`passphrase`、`private_key` の場合は、英字と数字を両方含む 32 文字以上の値（別の規則で置換されます）を除いて残ります（`pwdHash=…`、`privateKeyId=…`）
- `-u user:pass` と MySQL の `-p<pass>` 以外の形でコマンド引数に書いた認証情報
- 既知の接頭辞（`glpat-`、`hf_`、`sk_live_` など）がなく、区切り文字で 32 文字未満に分かれるトークン。接頭辞があっても数字を含まないもの
- `Authorization` header の外にある `Bearer` の後の、8 文字未満の値や英字だけの値
- `/Users`、`/home`、`/usr/home`、`/var/home`、`/mnt/<drive>/Users`、`/Volumes/<disk>/Users`、`C:\Users` など、既知の置き場所以外にあるホームディレクトリのパス
- 符号化ディレクトリ名で、アカウント名に `-` や `.` を含む場合の後半（`-Users-john-doe-repo` は `-Users-[REDACTED]-doe-repo` になります）。符号化した後は名前とパスの境目を区別できないためです。
  ただし、取り込みを実行している OS のユーザー名と、同じ発言（または同じ文脈）にある `/Users/<name>` や `/home/<name>` の `<name>` は、符号化した形（英数字以外を `-` にしたもの）を名前全体として置換します（`-Users-[REDACTED]-repo`）。
  ほかのユーザーの名前を確実に消したい場合は、`redactTerms` に符号化した形（`john-doe`）でも登録してください
- 第三者の氏名や社名（自動の氏名検出は行いません）

## storage と直接編集

```text
~/.repo-knowledge/
├── config.json
├── repositories.json
└── repos/<stable-storage-id>/
    ├── knowledge/*.md
    ├── raw/*.jsonl
    ├── events/*.jsonl
    ├── transactions/
    └── index.sqlite
```

会話ログ蒸留を使う場合は、同じ root に `conversation-distillation.json` と `conversations/` も作成します。
`conversations/` は canonical data ではありません。構成と管理方法は[会話データの管理](#conversation-data)を参照してください。

knowledge Markdown、raw JSONL、event JSONL、repository registry は canonical data です。
`index.sqlite` は派生 projection なので、削除後に `reindex` で再構築できます。

storage root は mode 700、config、canonical file、SQLite は mode 600 に矯正します。
stdout は MCP 接続中の JSON-RPC 専用で、diagnostic と provider log は stderr に出力します。

knowledge Markdown を直接削除すると検索結果から消えますが、evidence event は残ります。
proposed / stale な候補を取り下げる場合は、削除せず `review` または `reject` で却下してください。
`reject` は active rule には使えません。
既存 active rule を廃止する場合は、writer を停止して store 全体を backup した上で、対象 Markdown の frontmatter を `status: deprecated` に変更します。
変更後は `doctor` で整合性を確認してください。

tool 経由の更新は YAML frontmatter を再構成するため、comment、key 順、quote style を保持しません。
直接編集は command 実行中を避けてください。
ETag は更新開始前の変更を検出しますが、短い canonical commit 中の外部編集まで atomic CAS として保証しません。

security boundary、permission、prompt injection、knowledge poisoning は [SECURITY.md](../../SECURITY.md) を参照してください。
