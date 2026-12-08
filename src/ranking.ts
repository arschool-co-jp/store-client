// オンラインランキング。
// 呼ぶ回数を減らす（API は全ゲームで 1 日のリクエスト数の上限を分け合っている）:
//   送る … その日（日本時間）の自己ベストを超えたときだけ。送れなかった記録は端末に残し、あとで送り直す（24 時間まで）
//   取る … 同じ期間は 5 分使い回す（きのう・せんげつは、その日のあいだ使い回す）
import { StoreError } from './errors.js';
import { dayKey, type Period } from './period.js';
import type { Session } from './session.js';
import type { Store } from './storage.js';

export type Run = { score: number; drops: number; durationMs: number };
export type BoardEntry = { rank: number; name: string; score: number; me: boolean; pid: string };
export type Board = { entries: BoardEntry[]; myRank: number | null; myScore: number | null };

// sent: 届いた / queued: あとで送り直す / skipped: その日の自己ベストを超えていないので送らない /
// dropped: サーバーが受け付けない（ありえない記録、運営が止めたプレイヤー）
export type ReportResult = 'sent' | 'queued' | 'skipped' | 'dropped';
export type NameResult = { ok: true; name: string } | { ok: false; reason: 'ng' | 'network' | 'error' };

type Pending = Run & { id: string; at: number; day: string };
type State = { best: Record<string, number>; pending: Pending[] };

const KEY = 'ranking';
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const BOARD_CACHE_MS = 5 * 60 * 1000;

export class Ranking {
    private flushing: Promise<void> | null = null;
    private cache = new Map<string, { at: number; board: Board }>();

    constructor(
        private readonly session: Session,
        private readonly store: Store,
        private readonly now: () => number,
        private readonly uuid: () => string,
    ) {}

    private async state(): Promise<State> {
        const s = await this.store.get<State>(KEY);
        return { best: s?.best && typeof s.best === 'object' ? s.best : {}, pending: Array.isArray(s?.pending) ? s.pending : [] };
    }

    // 記録を送る。name: いまのなまえ（無ければ null）
    async report(run: Run, name: string | null = null): Promise<ReportResult> {
        const now = this.now();
        const day = dayKey(now);
        const s = await this.state();
        if (run.score <= (s.best[day] ?? 0)) return 'skipped';
        // 覚えておくのは、きょうの分だけ（古い日の自己ベストは捨てる）
        s.best = { [day]: run.score };
        // 同じ日の送り待ちは、いちばん高いものだけ残す
        s.pending = s.pending.filter(p => p.day !== day);
        const mine: Pending = { ...run, id: this.uuid(), at: now, day };
        s.pending.push(mine);
        await this.store.set(KEY, s);
        const results = await this.flush(name);
        return results.get(mine.id) ?? 'queued';
    }

    // 送り待ちの記録を送る（ページを開いたときにも呼ぶ）。24 時間を過ぎた記録は捨てる
    async flush(name: string | null = null): Promise<Map<string, ReportResult>> {
        const results = new Map<string, ReportResult>();
        while (this.flushing) await this.flushing;
        let release!: () => void;
        this.flushing = new Promise<void>(r => (release = r));
        try {
            const s = await this.state();
            const now = this.now();
            const keep: Pending[] = [];
            let stop = false;
            for (const p of s.pending) {
                if (now - p.at > MAX_AGE_MS) continue;
                if (stop) {
                    keep.push(p);
                    continue;
                }
                const result = await this.send(p, name);
                results.set(p.id, result);
                if (result === 'queued') {
                    keep.push(p);
                    stop = true; // つながらない・混んでいる。残りも次の機会に
                } else if (result === 'sent') {
                    this.forgetLiveBoards();
                }
            }
            if (keep.length !== s.pending.length) await this.store.set(KEY, { ...s, pending: keep });
        } finally {
            this.flushing = null;
            release();
        }
        return results;
    }

    private async send(p: Pending, name: string | null): Promise<ReportResult> {
        try {
            const r = await this.session.rpc<{ ok?: boolean }>('submit_run', {
                p_score: p.score,
                p_drops: p.drops,
                p_duration_ms: p.durationMs,
                p_name: name,
                p_run_id: p.id,
            });
            return r?.ok === true ? 'sent' : 'dropped';
        } catch (e) {
            return e instanceof StoreError && !e.retryable ? 'dropped' : 'queued';
        }
    }

    // ランキングを取る（force: 使い回さずに取り直す）。失敗は StoreError
    async board(period: Period, options: { limit?: number; force?: boolean } = {}): Promise<Board> {
        const limit = options.limit ?? 50;
        const key = `${period}:${limit}:${dayKey(this.now())}`;
        const hit = this.cache.get(key);
        const finished = period === 'yesterday' || period === 'lastMonth';
        if (hit && !options.force && (finished || this.now() - hit.at < BOARD_CACHE_MS)) return hit.board;
        const r = await this.session.rpc<{ entries?: BoardEntry[]; my_rank?: number | null; my_score?: number | null }>('get_board', {
            p_period: period,
            p_limit: limit,
        });
        const board: Board = {
            entries: Array.isArray(r?.entries) ? r.entries : [],
            myRank: typeof r?.my_rank === 'number' ? r.my_rank : null,
            myScore: typeof r?.my_score === 'number' ? r.my_score : null,
        };
        this.cache.set(key, { at: this.now(), board });
        return board;
    }

    // なまえを変える。返ってきた name（サーバーが整えたもの）を保存・表示する
    async setName(name: string): Promise<NameResult> {
        try {
            const r = await this.session.rpc<{ ok?: boolean; name?: string }>('set_name', { p_name: name });
            if (r?.ok === true && typeof r.name === 'string') {
                this.forgetLiveBoards();
                return { ok: true, name: r.name };
            }
            return { ok: false, reason: 'ng' };
        } catch (e) {
            return { ok: false, reason: e instanceof StoreError && !e.retryable ? 'error' : 'network' };
        }
    }

    // ランキングの行（pid）のなまえを運営に知らせる。届いたら true
    async reportPlayer(pid: string): Promise<boolean> {
        try {
            const r = await this.session.rpc<{ ok?: boolean; reason?: string }>('report_player', { p_target: pid });
            return r?.ok === true || r?.reason === 'self';
        } catch {
            return false;
        }
    }

    // いまの期間のランキングは取り直す（自分の記録・なまえが変わった）
    private forgetLiveBoards() {
        for (const key of [...this.cache.keys()]) if (!key.startsWith('yesterday:') && !key.startsWith('lastMonth:')) this.cache.delete(key);
    }

    // 「自分」が変わった（ID の作り直し・ほかの端末との結びつけ）。使い回しと、その日の自己ベストの覚えを捨てる（送り待ちは残す）
    async reset() {
        this.cache.clear();
        const s = await this.state();
        await this.store.set(KEY, { best: {}, pending: s.pending });
    }

    // ほかの端末と結びついた（同じプレイヤーになった）。ランキングの「自分」が変わるので取り直す
    forgetBoards() {
        this.cache.clear();
    }
}
