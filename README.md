# store-client

ブラウザで遊ぶゲームに、オンラインランキングと「べつの端末で遊ぶ」（引き継ぎコードで 2 台目を同じプレイヤーに結びつけ、セーブを同期する）を付けるためのクライアントライブラリ。

- 画面は持たない。認証・送り直し・引き継ぎの手順・同期の判断をライブラリが行い、ゲームは画面と、セーブの読み書きを用意する
- TypeScript / ES Modules。依存パッケージなし。ブラウザの `fetch` と `localStorage` を使う（差し替えできる）
- 登録・ログインはない。ブラウザごとの見えない ID を使い、個人情報は扱わない
- API が使えないときも例外でゲームを止めない（ランキングが出ない・同期しないだけになる）

利用には、API の管理者によるゲームの登録（ゲーム ID の発行と、ゲームを配信するオリジンの登録）が要る。

## 入れ方

[リリース](https://github.com/arschool-co-jp/store-client/releases) に添付した tarball を、URL で指定する。

```json
{
  "dependencies": {
    "@arschool/store-client": "https://github.com/arschool-co-jp/store-client/releases/download/v0.2.0/arschool-store-client-0.2.0.tgz"
  }
}
```

版を上げるときは、URL の版（2 か所）を書き換えて `npm install` する。変更点は [CHANGELOG.md](CHANGELOG.md)。

## 使い方

```ts
import { createStoreClient, checkName } from '@arschool/store-client';

const store = createStoreClient({
  gameId: 'mygame',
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

- `score` は整数で、高いほうが上。`drops` はその 1 回のプレイでの操作の回数、`durationMs` はプレイの時間（ミリ秒）。サーバーは、ゲームごとに決めた範囲を外れる記録を受け付けない
- **なまえは、HTML として解釈されない形で表示する**（`textContent`、React のテキストなど）。なまえには `<` `>` が入りうる
- `board()` は、つながらないとき `StoreError` を投げる（`retryable` が true なら、あとでやり直せる）

### べつの端末で遊ぶ

```ts
// もとの端末: コードを出す（12 桁、24 時間有効）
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

- API を直接呼ばず、このライブラリを通す（認証・送り直し・呼ぶ回数の抑え方をそろえるため）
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
