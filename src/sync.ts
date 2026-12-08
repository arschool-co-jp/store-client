// 結びついた端末のあいだの、セーブの同期。
// 結びついたプレイヤーは、セーブの正本をサーバーに置く（version は書くたびに 1 増える）。端末は「最後にサーバーと合わせた版と中身」を覚えておき、
//   - サーバーだけが進んでいたら取り込む
//   - 端末だけが進んでいたら送る
//   - 両方が進んでいたら、利用者に選んでもらう（黙ってどちらかを捨てない）
// 結びついていない（1 台だけの）あいだは、端末が正本で、サーバーは何も持たない。
import { StoreError } from './errors.js';
import type { Session } from './session.js';
import type { Store } from './storage.js';

export type SaveData = Record<string, unknown>;

export type SyncHandlers<T extends SaveData = SaveData> = {
    // 端末のいまのセーブ（同期する分だけ。音量など端末ごとの設定は入れない）
    read: () => T | Promise<T>;
    // サーバーのセーブを端末に取り込む
    write: (data: T) => void | Promise<void>;
    // 両方で進んでいたとき、どちらで続けるかを利用者に聞く
    choose: (conflict: { local: T; remote: T; remoteUpdatedAt: number | null }) => 'local' | 'remote' | Promise<'local' | 'remote'>;
};

// skipped: 前の確認から間がないので呼ばなかった / offline: つながらなかった / not_linked: 結びついていない /
// unlinked: 結びつきが外れていた（1 台の状態に戻した。端末の中身はそのまま）/ unchanged: そろっている /
// pushed: 端末の中身を送った / pulled: サーバーの中身を取り込んだ /
// error: ゲーム側の read / write / choose が例外を投げた（何も変えていない。次の機会にやり直す）
export type SyncStatus = 'skipped' | 'offline' | 'not_linked' | 'unlinked' | 'unchanged' | 'pushed' | 'pulled' | 'error';

export type CheckOptions = {
    // 前の確認から 1 分たっていなくても確かめる（ページを開いたとき）
    force?: boolean;
    // 「端末の中身」として比べるセーブ。省くと read() の値。
    // ページを開いた直後に、遊んでいなくてもセーブが変わるゲーム（ログインのごほうびなど）は、変わる前のセーブを渡す
    // （渡さないと、開くたびに「端末で進めた」とみなされ、ほかの端末でも進めていたときに毎回 choose が呼ばれる）
    local?: SaveData;
};

type State = {
    linked: boolean;
    version: number; // 最後に合わせたサーバーの版
    base: string | null; // 最後に合わせた中身
    seed: string | null; // 引き継ぎコードを出したときに預けた中身（結びついたあとの最初の確認で使う）
};
type Remote = { version: number; data: SaveData; updatedAt: number | null };

const KEY = 'sync';
const MIN_INTERVAL_MS = 60_000;
const EMPTY: State = { linked: false, version: 0, base: null, seed: null };

// キーの順番に左右されない文字列にする（中身が同じかどうかを比べるため）
export function canonical(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
    if (value && typeof value === 'object') {
        const o = value as Record<string, unknown>;
        return `{${Object.keys(o)
            .filter(k => o[k] !== undefined)
            .sort()
            .map(k => `${JSON.stringify(k)}:${canonical(o[k])}`)
            .join(',')}}`;
    }
    return JSON.stringify(value ?? null);
}

const isSave = (v: unknown): v is SaveData => !!v && typeof v === 'object' && !Array.isArray(v);

export class Sync {
    private handlers: SyncHandlers | null = null;
    private lastCheck: number | null = null;
    private queue: Promise<unknown> = Promise.resolve();

    constructor(
        private readonly session: Session,
        private readonly store: Store,
        private readonly now: () => number,
        private readonly onLinkChange: () => void,
    ) {}

    configure<T extends SaveData>(handlers: SyncHandlers<T>) {
        this.handlers = handlers as unknown as SyncHandlers;
    }

    private async load(): Promise<State> {
        const s = await this.store.get<State>(KEY);
        return s && typeof s.linked === 'boolean' ? { ...EMPTY, ...s } : { ...EMPTY };
    }

    private save(state: State) {
        return this.store.set(KEY, state);
    }

    // 1 つずつ実行する（確認と送信が重ならないように）
    private exclusive<R>(fn: () => Promise<R>): Promise<R> {
        const run = this.queue.then(fn, fn);
        this.queue = run.catch(() => undefined);
        return run;
    }

    private need(): SyncHandlers {
        if (!this.handlers) throw new Error('store-client: sync.configure() を先に呼んでください');
        return this.handlers;
    }

    async isLinked(): Promise<boolean> {
        return (await this.load()).linked;
    }

    // サーバーの版を確かめて、そろえる。ページを開いたとき（force: true）と、タブが見えるようになったときに呼ぶ。
    // force でなければ、前の確認から 1 分たっていないときは何もしない
    check(options: CheckOptions = {}): Promise<SyncStatus> {
        this.need();
        return this.exclusive(() => this.guarded(() => this.doCheck(options)));
    }

    // ゲーム側の関数（read / write / choose）の例外を外に出さない
    private async guarded(fn: () => Promise<SyncStatus>): Promise<SyncStatus> {
        try {
            return await fn();
        } catch {
            return 'error';
        }
    }

    private async doCheck(options: CheckOptions): Promise<SyncStatus> {
        const now = this.now();
        if (!options.force && this.lastCheck !== null && now - this.lastCheck < MIN_INTERVAL_MS) return 'skipped';
        this.lastCheck = now;
        let remote: Remote | null;
        try {
            remote = await this.fetchRemote();
        } catch {
            return 'offline';
        }
        const state = await this.load();
        if (!remote) {
            if (!state.linked) return 'not_linked';
            await this.save({ ...EMPTY });
            this.onLinkChange();
            return 'unlinked';
        }
        if (!state.linked) this.onLinkChange();
        return this.reconcile(state, remote, 0, options.local);
    }

    // 区切り（ゲームオーバーなど）で呼ぶ。結びついていて、最後に合わせた中身から変わっていれば送る
    push(): Promise<SyncStatus> {
        const h = this.need();
        return this.exclusive(() =>
            this.guarded(async () => {
                const state = await this.load();
                if (!state.linked) return 'not_linked';
                const local = await h.read();
                if (canonical(local) === state.base) return 'unchanged';
                return this.put(state, state.version, local, 0);
            }),
        );
    }

    private async fetchRemote(): Promise<Remote | null> {
        const r = await this.session.rpc<{ linked?: boolean; version?: number; data?: unknown; updated_at?: string }>('get_save', {});
        if (r?.linked !== true) return null;
        if (typeof r.version !== 'number' || !isSave(r.data)) throw new StoreError('bad_reply', true);
        return { version: r.version, data: r.data, updatedAt: Date.parse(r.updated_at ?? '') || null };
    }

    private async reconcile(state: State, remote: Remote, depth: number, given?: SaveData): Promise<SyncStatus> {
        const h = this.need();
        const local = given ?? (await h.read());
        const localText = canonical(local);
        const remoteText = canonical(remote.data);
        // 最後に合わせた中身。結びついたばかりなら、コードを出したときに預けた中身
        const base = state.linked ? state.base : state.seed;
        const synced: State = { linked: true, version: remote.version, base: remoteText, seed: null };

        if (state.linked && remote.version === state.version) {
            if (localText === state.base) return 'unchanged';
            return this.put(state, state.version, local, depth);
        }
        if (remoteText === localText) {
            await this.save(synced);
            return 'unchanged';
        }
        const remoteChanged = base === null || remoteText !== base;
        const localChanged = base === null || localText !== base;
        if (!remoteChanged) {
            // サーバーは最後に合わせた中身のまま（版の番号だけ進んだ）。端末で進めた分を送る
            await this.save(synced);
            return this.put(synced, remote.version, local, depth);
        }
        if (!localChanged) return this.pull(remote);
        const choice = await h.choose({ local, remote: remote.data, remoteUpdatedAt: remote.updatedAt });
        if (choice === 'remote') return this.pull(remote);
        // 端末の中身で続ける。送れなかったときに次の機会に送れるよう、先に版を合わせておく
        await this.save(synced);
        return this.put(synced, remote.version, given ?? (await h.read()), depth);
    }

    private async pull(remote: Remote): Promise<SyncStatus> {
        await this.need().write(remote.data);
        await this.save({ linked: true, version: remote.version, base: canonical(remote.data), seed: null });
        return 'pulled';
    }

    private async put(state: State, baseVersion: number, local: SaveData, depth: number): Promise<SyncStatus> {
        let r: { ok?: boolean; version?: number; reason?: string; data?: unknown };
        try {
            r = await this.session.rpc('put_save', { p_base_version: baseVersion, p_data: local });
        } catch {
            return 'offline'; // 端末の中身は変わったままなので、次の機会に送る
        }
        if (r?.ok === true && typeof r.version === 'number') {
            await this.save({ linked: true, version: r.version, base: canonical(local), seed: null });
            return 'pushed';
        }
        if (r?.reason === 'conflict' && typeof r.version === 'number' && isSave(r.data) && depth < 2) {
            // ほかの端末が先に書いていた
            return this.reconcile(state, { version: r.version, data: r.data, updatedAt: null }, depth + 1);
        }
        if (r?.reason === 'not_linked') {
            await this.save({ ...EMPTY });
            this.onLinkChange();
            return 'unlinked';
        }
        return 'offline';
    }

    // 引き継ぎコードを出した。預けた中身を覚えておく（結びついたあと、そこから進めた分を送るため）
    async markIssued(save: SaveData) {
        const state = await this.load();
        if (!state.linked) await this.save({ ...state, seed: canonical(save) });
    }

    // 引き継ぎで受け取って結びついた。受け取った中身を「最後に合わせた中身」にする（版は次の確認で合わせる）
    async markReceived(save: SaveData) {
        await this.save({ linked: true, version: 0, base: canonical(save), seed: null });
        this.lastCheck = null;
        this.onLinkChange();
    }

    // ID を作り直した・この端末を外した。1 台の状態に戻す（端末のセーブには触らない）
    async reset() {
        await this.store.remove(KEY);
        this.lastCheck = null;
    }
}
