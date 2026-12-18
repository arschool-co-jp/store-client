// ゲーム用の API（オンラインランキング・べつの端末との引き継ぎとセーブの同期）のクライアント。
// 画面は持たない。認証・再送・引き継ぎの手順・同期の判断をここで行い、ゲームは画面と、セーブの読み書きを用意する。
import { Ranking } from './ranking.js';
import { Session } from './session.js';
import { defaultStorage, Store, type StorageLike } from './storage.js';
import { Sync, type SaveData } from './sync.js';
import { Transfer, type CodeDigits } from './transfer.js';

export { StoreError } from './errors.js';
export { checkName, cleanName, normalizeName, DEFAULT_NAME, NAME_MAX } from './names.js';
export { PERIODS, type Period } from './period.js';
export type { Board, BoardEntry, NameResult, Ranking, ReportResult, Run } from './ranking.js';
export { memoryStorage, type StorageLike } from './storage.js';
export { canonical, type CheckOptions, type SaveData, type Sync, type SyncHandlers, type SyncStatus } from './sync.js';
export { CODE_DIGITS, formatCode, type CodeDigits, type IssueResult, type PreviewResult, type ReceiveResult, type ResumeResult, type Transfer, type TransferFailure, type TransferSummary } from './transfer.js';

export const VERSION = '0.3.0';

export type Environment = 'production' | 'staging';

const HOSTS: Record<Environment, string> = {
    production: 'https://store.arschool.net',
    staging: 'https://store-stg.arschool.net',
};

export type StoreClientOptions = {
    // ゲーム ID（API の管理者から伝えられたもの）
    gameId: string;
    // 接続先。production の API は、そのゲームの production のオリジンからしか呼べない（それ以外は staging を使う）
    environment?: Environment;
    // 接続先を直接指定する（ローカルで動かした API など）。environment より優先
    baseUrl?: string;
    // 引き継ぎコードの桁数（API の管理者から伝えられたもの。6 か 12。既定は 12）
    codeDigits?: CodeDigits;
    // 保存先（既定は localStorage）
    storage?: StorageLike;
    // ID を作り直したとき（この端末の ID がサーバーで無効になっていた・この端末を外した）。
    // ランキング上は別人になり、結びつきも外れている。端末のセーブをどうするかは、ゲームが決める
    onIdentityReset?: () => void;
    // テスト用
    fetch?: typeof fetch;
    now?: () => number;
    timeoutMs?: number;
};

export type StoreClient = {
    gameId: string;
    baseUrl: string;
    ranking: Ranking;
    transfer: Transfer;
    sync: Sync;
    // ページを開いたときに 1 回呼ぶ: 送り待ちの記録と、確定待ちの引き継ぎを送り直し、結びついていればセーブをそろえる。
    // name: いまのなまえ（記録と一緒に送る。無ければ null）。API が使えなくても例外にしない。
    // options.local: ページを開いた時点のセーブ（開いた直後に、遊んでいなくてもセーブが変わるゲームは渡す。sync.check の local と同じ）
    start(name?: string | null, options?: { local?: SaveData }): Promise<void>;
};

const GAME_ID = /^[a-z][a-z0-9-]{1,30}$/;

export function createStoreClient(options: StoreClientOptions): StoreClient {
    if (!GAME_ID.test(options.gameId)) throw new Error(`store-client: gameId の形が違います: ${options.gameId}`);
    const host = (options.baseUrl ?? `${HOSTS[options.environment ?? 'staging']}/${options.gameId}`).replace(/\/+$/, '');
    const store = new Store(options.storage ?? defaultStorage(), `store-client:${options.gameId}:`);
    const now = options.now ?? (() => Date.now());
    const doFetch: typeof fetch = options.fetch ?? ((input, init) => fetch(input, init));

    // ID を作り直したら、前の ID に結びついた端末側の状態を片付ける（送り待ちの記録は残し、新しい ID で送る）
    const onReset = async () => {
        await Promise.all([sync.reset(), ranking.reset(), transfer.reset()]);
        options.onIdentityReset?.();
    };
    const session = new Session({ baseUrl: host, store, fetch: doFetch, now, timeoutMs: options.timeoutMs ?? 10_000, onReset });
    const ranking = new Ranking(session, store, now, () => crypto.randomUUID());
    const sync = new Sync(session, store, now, () => ranking.forgetBoards());
    if (options.codeDigits !== undefined && options.codeDigits !== 6 && options.codeDigits !== 12) {
        throw new Error(`store-client: codeDigits は 6 か 12 です: ${String(options.codeDigits)}`);
    }
    const transfer = new Transfer(session, store, sync, ranking, options.codeDigits);

    return {
        gameId: options.gameId,
        baseUrl: host,
        ranking,
        transfer,
        sync,
        async start(name = null, options = {}) {
            try {
                await transfer.resume();
                await ranking.flush(name);
                await sync.check({ force: true, local: options.local });
            } catch {
                // 保存先やネットワークの失敗で、ゲームの開始を止めない
            }
        },
    };
}
