# store-client

ブラウザで遊ぶゲームに、オンラインランキングと「べつの端末で遊ぶ」（引き継ぎコードで 2 台目を同じプレイヤーに結びつけ、セーブを同期する）を付けるためのクライアントライブラリ。

- 画面は持たない。認証・送り直し・引き継ぎの手順・同期の判断をライブラリが行い、ゲームは画面と、セーブの読み書きを用意する
- TypeScript / ES Modules。依存パッケージなし。ブラウザの `fetch` と `localStorage` を使う（差し替えできる）
- 登録・ログインはない。ブラウザごとの見えない ID を使い、個人情報は扱わない
- API が使えないときも例外でゲームを止めない（ランキングが出ない・同期しないだけになる）

ゲームを作る側は、**このリポジトリだけを見れば実装を進められる**（この README、[組み込むときの指示文](docs/game-agent-prompt.md)、パッケージに付いている型定義）。サーバーの仕組みや通信の中身を知る必要はない。サーバーを直接呼ばず、このライブラリを通して使う。

| 文書 | 内容 |
| --- | --- |
| この README | ライブラリの使い方と決まり（正本） |
| [docs/game-agent-prompt.md](docs/game-agent-prompt.md) | ゲームに組み込むときに、ゲームのリポジトリで作業する AI エージェント（または開発者）へ渡す指示文。ゲーム側で決めること・確認項目・報告の形 |
| [CHANGELOG.md](CHANGELOG.md) | 版ごとの変更点 |

## 利用の前に

サービスの管理者にゲームを登録してもらい、次の値を受け取る。登録が済むまで、ゲームからは使えない。

| 受け取るもの | 内容 |
| --- | --- |
| ゲーム ID | `createStoreClient` の `gameId` に書く |
| 登録したオリジン | ゲームを配信するオリジン（production / staging・ローカル開発）。**登録したオリジンで動いているゲームからしか使えない**（ブラウザが止める）。production の接続先は、production のオリジンからだけ使える |
| 記録の検証の値 | 1 回の操作で伸びる上限、刻み、1 回の操作の最短時間、記録の上限。これを外れる記録は受け付けられない（下記「ランキング」） |
| 引き継ぎを使うか | 使わない登録のゲームでは、`transfer` と `sync` は使えない |
| 引き継ぎコードの桁数 | 6 か 12（ゲームごとに決まっている）。`createStoreClient` の `codeDigits` に書く。登録と違う桁数を書くと、コードの表示と入力が合わない |
| 連絡先 | 質問・相談・不具合の報告を受ける場所 |

データはゲームごとに別で、production と staging も別（staging のデータは試験用で、予告なく消えることがある）。秘密の値（キーなど）は無い。

## 入れ方

[リリース](https://github.com/arschool-co-jp/store-client/releases) に添付した tarball を、URL で指定する。

```json
{
  "dependencies": {
    "@arschool/store-client": "https://github.com/arschool-co-jp/store-client/releases/download/v0.3.0/arschool-store-client-0.3.0.tgz"
  }
}
```

版を上げるときは、URL の版（2 か所）を書き換えて `npm install` する。変更点は [CHANGELOG.md](CHANGELOG.md)。

## 使い方

```ts
import { createStoreClient, checkName } from '@arschool/store-client';

const store = createStoreClient({
  gameId: 'mygame',
  // 引き継ぎコードの桁数（管理者から受け取った値。6 か 12。書かなければ 12）
  codeDigits: 6,
  // production の API は、ゲームの production のオリジンからしか呼べない。それ以外（staging・ローカル開発）は staging
  environment: location.origin === 'https://game.example.jp' ? 'production' : 'staging',
  // この端末の ID が作り直されたとき（ランキング上は別人になり、結びつきも外れている）
  onIdentityReset: () => {},
});

// セーブの同期を使うなら、読み書きと、両方で進んでいたときの選び方を渡す
store.sync.configure({
  read: () => loadSave(),               // 端末のいまのセーブ（同期する分だけ。音量など端末ごとの設定は入れない）
  write: save => applySave(save),       // サーバーのセーブを端末に取り込む
  choose: ({ local, remote }) => askPlayer(local, remote), // 'local'（この端末で続ける）か 'remote'（取り込む）
});

// ページを開いたときに 1 回: 送り待ちの記録・確定待ちの引き継ぎを送り直し、セーブをそろえる
await store.start(playerName, { local: saveAtOpen });
```

### ランキング

```ts
// ゲームオーバーのたびに呼んでよい（その日の自己ベストを超えたときだけ送る）
const result = await store.ranking.report({ score, drops, durationMs }, playerName);
// 'sent' 届いた / 'queued' あとで送り直す / 'skipped' 自己ベストを超えていない / 'dropped' サーバーが受け付けない

const board = await store.ranking.board('today');   // 'today' | 'yesterday' | 'month' | 'lastMonth' | 'all'（日本時間）
// { entries: [{ rank, name, score, me, pid }], myRank, myScore }。同じ期間は 5 分使い回す

if (checkName(input) === null) { /* その場で言い直してもらう */ }
const named = await store.ranking.setName(input);   // { ok: true, name } | { ok: false, reason: 'ng' | 'network' | 'error' }

await store.ranking.reportPlayer(entry.pid);        // よくないなまえを運営に知らせる
```

- `score` は整数で、高いほうが上。`drops` はその 1 回のプレイでの操作の回数、`durationMs` はプレイの時間（ミリ秒）
- **ありえない記録は受け付けられない**（`report()` が `dropped` を返す）。登録した値に対して、次のどれかに当たるもの: `score <= 0`、`drops <= 0`、`score > drops × 1 回の上限`、`durationMs < drops × 1 回の最短時間`、`score > 記録の上限`、`score` が刻みの倍数でない。正しいプレイがこれに当たるなら、送る値の作り方か、登録した値が合っていない（管理者に相談する）
- 期間は、サーバーが記録を受け取った時刻（日本時間）で決まる。同じプレイヤーの記録は、3 秒に 1 回まで（早すぎるものは、ライブラリがあとで送り直す）
- なまえは 10 文字まで。URL・メールアドレスらしいもの、6 桁以上続く数字、よくない言葉は使えない（`checkName()` で、その場で確かめられる）。サーバーだけが知っている言葉もあるので、`setName()` の結果が正。既定のなまえは「ななし」（`DEFAULT_NAME`）
- **なまえは、HTML として解釈されない形で表示する**（`textContent`、React のテキストなど）。なまえには `<` `>` が入りうる
- `board()` は、つながらないとき `StoreError` を投げる（`retryable` が true なら、あとでやり直せる）

### べつの端末で遊ぶ

```ts
// もとの端末: コードを出す（数字 6 桁か 12 桁、24 時間有効）
const issued = await store.transfer.issue(loadSave());      // { ok: true, code, expiresAt } | { ok: false, reason }

// あたらしい端末: 中身を確かめる → 受け取って、端末に保存して、確定する
const preview = await store.transfer.preview(code);          // { ok: true, summary: { best, points, plays, name }, expiresAt }
const received = await store.transfer.receive(code, save => applySave(save));
// { ok: true, linked: true }  結びついた
// { ok: true, linked: false } 端末への保存まで済んだが、確定がまだ届いていない（次の start() が送り直す）
// { ok: false, reason }       not_found / used / expired / too_many_tries / same_device / linked / too_many_devices /
//                             network（つながらなかった）/ save_failed（端末に保存できなかった。端末のデータは元のまま）/
//                             confirm_failed（端末への保存は済んだが、結びつけはできなかった。データは受け取ったもの）/ error

// この端末を外す（成功すると、この端末の ID は作り直しになる。端末のセーブを最初からに戻すのはゲームの仕事）
await store.transfer.unlink();                               // { ok: true } | { ok: false, reason: 'last_device' | … }
```

- コードは数字で、桁数はゲームごと（6 桁か 12 桁。`store.transfer.codeDigits`）。24 時間有効。表示は `store.transfer.formatCode(code)`（6 桁は `123 456`、12 桁は `1234 5678 9012`）、入力が桁数ちょうどかは `store.transfer.isComplete(code)` で確かめられる。入力に空白や区切りが混ざっていても構わない。新しいコードを出すと、まだ受け取られていない前のコードは使えなくなる。1 人のプレイヤーに結びつけられる端末は 5 台まで
- 受け取った端末のもとの記録は、結びついた先のプレイヤーにまとめられる（期間ごとに高いほうが残る）。結びついたあとは、どの端末でも同じプレイヤー（同じ順位・なまえ）になる
- 確定が届かなかったとき（`linked: false`）は、受け取りから 7 日のあいだ、`start()` が送り直す
- コードの入力の間違いは、端末ごとに 1 時間 10 回まで（同じ回線からの間違いが多いときも、しばらく `too_many_tries` になる）
- 預けるセーブは、JSON で 64KB まで・入れ子は 32 段まで。`summary` に出したい値は `best`、`save.points`、`save.plays`（数値）、`save.name`（文字列）に置く。**個人情報・トークンを入れない**
- `receive()` に渡す関数は、端末への保存に失敗したら例外を投げる（元の状態に戻しておく）。そのときは確定を送らない
- `too_many_tries` のときに、自動でやり直さない

### セーブの同期

結びついた端末のあいだで、セーブの正本をサーバーに置く。結びついていない（1 台だけの）あいだは、何も送らない。

```ts
// タブが見えるようになったとき（前の確認から 1 分たっていなければ、何もしない）
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') void store.sync.check();
});

// 区切り（ゲームオーバーなど）で: 変わっていれば送る
await store.sync.push();
```

| 返り値 | 意味 |
| --- | --- |
| `skipped` | 前の確認から間がないので呼ばなかった |
| `offline` | つながらなかった（次の機会にそろえる） |
| `not_linked` | 結びついていない |
| `unlinked` | 結びつきが外れていた（1 台の状態に戻した。端末の中身はそのまま） |
| `unchanged` | そろっている |
| `pushed` | 端末の中身を送った |
| `pulled` | サーバーの中身を取り込んだ（`write` が呼ばれた） |
| `error` | ゲーム側の `read` / `write` / `choose` が例外を投げた（何も変えていない。次の機会にやり直す） |

- サーバーだけが進んでいたら取り込み、端末だけが進んでいたら送り、両方が進んでいたら `choose` で利用者に選んでもらう
- コードを出したあとに、もとの端末で進めた分は、結びついたあとの最初の確認で送る（消えない）
- 中身が同じかどうかは、キーの順番に左右されない形で比べる。`read` が返す値に、呼ぶたびに変わるもの（時刻など）を入れない
- **ページを開いた直後に、遊んでいなくてもセーブが変わるゲーム**（ログインのごほうび・日替わりのスタンプなど）は、変わる前のセーブを `start(name, { local })` に渡す。渡さないと、開くたびに「この端末で進めた」とみなされ、ほかの端末でも進めていたときに毎回 `choose` が呼ばれる。渡した場合、サーバーのほうが進んでいれば取り込み（`write`）、そのあとでゲームが開いたときの変更をやり直す

## 守ってほしいこと

- サーバーを直接呼ばず、このライブラリを通す（認証・送り直し・呼ぶ回数の抑え方をそろえるため）。通信の中身（URL・リクエストの形）に頼った実装をしない（予告なく変わる）
- ライブラリの中身を書き換えない・写さない（足りない機能・不具合は、管理者に知らせる）
- サーバーにつながらなくても、ゲームは遊べるようにする（`start()` の完了を待ってゲームの開始を止めない）
- タイマーで定期的に呼ぶ処理を作らない。`board()`・`check()`・`report()` は、ライブラリが回数を抑える前提で、画面を開いたとき・タブが見えたとき・区切りで呼ぶ
- トークン・引き継ぎコード・セーブの中身をログに出さない
- 保存先のキーは `store-client:<ゲーム ID>:` で始まる。ゲーム側で消さない（`session` を消すと、ランキング上は別人になる）

## 開発

```bash
npm ci
npm run check    # 型チェックとテスト（API のまねをするサーバーを使う。ネットワークに出ない）
npm pack         # 配る tarball を作る
```

リリース: `package.json` の `version` と `src/index.ts` の `VERSION` を上げ、`CHANGELOG.md` にその版の節を書いてから、`v<版>` のタグを push する。GitHub Actions がテストを通し、tarball をリリースに添付する。

## ライセンス

オープンソースではありません。著作権はアルスクール株式会社に帰属します。アルスクール株式会社の許可なく、複製・改変・再配布はできません。利用条件は [LICENSE](LICENSE) を見てください。
