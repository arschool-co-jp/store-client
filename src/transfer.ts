// べつの端末で遊ぶ（引き継ぎコード）。
//   1. もとの端末: セーブを預けて、コードをもらう（issue。数字 6 桁か 12 桁で、桁数はゲームごと。24 時間有効）
//   2. あたらしい端末: コードの中身を確かめる（preview。コードは消費しない）
//   3. あたらしい端末: 受け取る → 端末に保存する → 確定する（receive）。確定で、この端末がもとの端末と同じプレイヤーに結びつく
// 確定が届かなかったときは、コードを端末に残して、次に開いたときに送り直す（resume）。
import { StoreError } from './errors.js';
import type { Ranking } from './ranking.js';
import type { Session } from './session.js';
import type { Store } from './storage.js';
import { canonical, type SaveData, type Sync } from './sync.js';

export type TransferSummary = { best: number | null; points: number | null; plays: number | null; name: string | null };

// サーバーが返す理由（not_found / used / expired / too_many_tries / same_device / linked / too_many_devices / last_device）と、
// network（つながらなかった。あとでもう一度）、save_failed（端末に保存できなかった。端末のデータは元のまま）、
// confirm_failed（端末への保存は済んだが、結びつけはできなかった。端末のデータは受け取ったものに置き換わっている）、error（そのほか）
export type TransferFailure = { ok: false; reason: string };
export type IssueResult = { ok: true; code: string; expiresAt: number } | TransferFailure;
export type PreviewResult = { ok: true; summary: TransferSummary; expiresAt: number | null } | TransferFailure;
// linked: false は、端末への保存まで済んだが、確定がまだ届いていない（次に開いたときに resume が送り直す）
export type ReceiveResult = { ok: true; linked: boolean } | TransferFailure;
export type ResumeResult = 'none' | 'linked' | 'pending' | 'failed';

type PendingConfirm = { code: string; base: string };

const KEY = 'pendingConfirm';
// コードの桁数（ゲームごとに、API の管理者が決める。createStoreClient の codeDigits に渡す）
export type CodeDigits = 6 | 12;
// codeDigits を渡さないときの桁数。ゲームの桁数は store.transfer.codeDigits を見る
export const CODE_DIGITS = 12;

const digitsOf = (code: string) => code.replace(/\D/g, '');
const failure = (e: unknown): TransferFailure => ({ ok: false, reason: e instanceof StoreError && !e.retryable ? 'error' : 'network' });
const isSave = (v: unknown): v is SaveData => !!v && typeof v === 'object' && !Array.isArray(v);

// 表示用に区切る。6 桁は 123 456（3 桁ずつ）、12 桁は 1234 5678 9012（4 桁ずつ）。桁数を超えた分は捨てる。
// 入力の途中（桁が足りない）でも使える。ゲームの桁数で区切るには store.transfer.formatCode(code) を使う
export function formatCode(code: string, digits: number = CODE_DIGITS): string {
    const group = digits <= 6 ? 3 : 4;
    return digitsOf(code)
        .slice(0, digits)
        .replace(new RegExp(`(\\d{${group}})(?=\\d)`, 'g'), '$1 ');
}

export class Transfer {
    constructor(
        private readonly session: Session,
        private readonly store: Store,
        private readonly sync: Sync,
        private readonly ranking: Ranking,
        // このゲームのコードの桁数
        readonly codeDigits: CodeDigits = CODE_DIGITS,
    ) {}

    // このゲームの桁数で、表示用に区切る（6 桁は 123 456、12 桁は 1234 5678 9012）。入力欄の整形にも使える
    formatCode(code: string): string {
        return formatCode(code, this.codeDigits);
    }

    // 入力されたコードが、このゲームの桁数ちょうどか（空白・区切りは数えない）
    isComplete(code: string): boolean {
        return digitsOf(code).length === this.codeDigits;
    }

    // コードを出す（save: 預けるセーブ。JSON で 64KB まで・入れ子は 32 段まで。個人情報を入れない）
    async issue(save: SaveData): Promise<IssueResult> {
        try {
            const r = await this.session.rpc<{ ok?: boolean; code?: string; expires_at?: string; reason?: string }>('create_transfer', { p_save: save });
            if (r?.ok !== true || typeof r.code !== 'string') return { ok: false, reason: r?.reason ?? 'error' };
            await this.sync.markIssued(save);
            return { ok: true, code: r.code, expiresAt: Date.parse(r.expires_at ?? '') || Date.now() + 24 * 60 * 60 * 1000 };
        } catch (e) {
            return failure(e);
        }
    }

    // コードの中身を確かめる
    async preview(code: string): Promise<PreviewResult> {
        try {
            const r = await this.session.rpc<{ ok?: boolean; reason?: string; summary?: Partial<TransferSummary>; expires_at?: string }>('preview_transfer', {
                p_code: digitsOf(code),
            });
            if (r?.ok !== true) return { ok: false, reason: r?.reason ?? 'error' };
            const s = r.summary ?? {};
            const num = (v: unknown) => (typeof v === 'number' ? v : null);
            return {
                ok: true,
                summary: { best: num(s.best), points: num(s.points), plays: num(s.plays), name: typeof s.name === 'string' ? s.name : null },
                expiresAt: Date.parse(r.expires_at ?? '') || null,
            };
        } catch (e) {
            return failure(e);
        }
    }

    // 受け取って、端末に保存して、確定する。
    // apply: 受け取ったセーブを端末に保存する。失敗したら例外を投げる（確定を送らない。apply の中で元の状態に戻しておく）
    async receive<T extends SaveData = SaveData>(code: string, apply: (save: T) => void | Promise<void>): Promise<ReceiveResult> {
        const digits = digitsOf(code);
        let save: SaveData;
        try {
            const r = await this.session.rpc<{ ok?: boolean; reason?: string; save?: unknown }>('claim_transfer', { p_code: digits });
            if (r?.ok !== true) return { ok: false, reason: r?.reason ?? 'error' };
            if (!isSave(r.save)) return { ok: false, reason: 'error' };
            save = r.save;
        } catch (e) {
            return failure(e);
        }
        try {
            await apply(save as T);
        } catch {
            return { ok: false, reason: 'save_failed' };
        }
        const pending: PendingConfirm = { code: digits, base: canonical(save) };
        await this.store.set(KEY, pending);
        const result = await this.confirm(pending, save);
        if (result === 'linked') return { ok: true, linked: true };
        if (result === 'pending') return { ok: true, linked: false };
        return { ok: false, reason: 'confirm_failed' };
    }

    // 確定が届いていないコードがあれば、送り直す（ページを開いたときに呼ぶ）
    async resume(): Promise<ResumeResult> {
        const pending = await this.store.get<PendingConfirm>(KEY);
        if (!pending || typeof pending.code !== 'string') return 'none';
        let save: SaveData | null = null;
        try {
            save = JSON.parse(pending.base) as SaveData;
        } catch {
            // 壊れていても、確定は送る
        }
        return this.confirm(pending, save);
    }

    private async confirm(pending: PendingConfirm, save: SaveData | null): Promise<'linked' | 'pending' | 'failed'> {
        try {
            const r = await this.session.rpc<{ ok?: boolean }>('confirm_transfer', { p_code: pending.code });
            await this.store.remove(KEY);
            if (r?.ok !== true) return 'failed'; // 期限切れ など。もうできない
        } catch (e) {
            if (e instanceof StoreError && !e.retryable) {
                await this.store.remove(KEY);
                return 'failed';
            }
            return 'pending';
        }
        this.ranking.forgetBoards();
        if (save) {
            await this.sync.markReceived(save);
            try {
                // サーバーの版に合わせる（ほかの端末が先に進めていたら、ここで取り込む）
                await this.sync.check({ force: true });
            } catch {
                // sync.configure() をしていないゲーム（同期を使わない）では何もしない
            }
        }
        return 'linked';
    }

    // この端末を外す。成功すると、この端末の ID は使えなくなる（ライブラリは ID を捨てて、次の呼び出しで作り直す）。
    // 端末のセーブを最初からに戻すのは、ゲーム側の仕事（押す前に、消えることを利用者に確かめる）
    async unlink(): Promise<{ ok: true } | TransferFailure> {
        try {
            const r = await this.session.rpc<{ ok?: boolean; reason?: string }>('unlink_device', {});
            if (r?.ok !== true) return { ok: false, reason: r?.reason ?? 'error' };
        } catch (e) {
            return failure(e);
        }
        await this.session.forget();
        return { ok: true };
    }

    async reset() {
        await this.store.remove(KEY);
    }
}
