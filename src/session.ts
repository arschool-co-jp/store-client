// 匿名の認証と、API の呼び出し。
// - 登録はさせず、ブラウザごとの見えない ID をサーバーからもらって保存する（refresh_token がその ID そのもの）
// - 401 のときは、トークンを更新して 1 回だけやり直す。更新も拒否されたら、ID を捨てて作り直す
// - 混んでいる（429）・サーバーの一時的な失敗（5xx）・つながらないときは、ID を捨てない
import { StoreError } from './errors.js';
import type { Store } from './storage.js';

type Tokens = { access: string; refresh: string; expiresAt: number };

export type SessionOptions = {
    baseUrl: string;
    store: Store;
    fetch: typeof fetch;
    now: () => number;
    timeoutMs: number;
    // ID を作り直したとき（前の ID に結びついた端末側の状態を片付ける）
    onReset: () => Promise<void>;
};

const KEY = 'session';
const RENEW_BEFORE_MS = 60_000;

export class Session {
    private tokens: Tokens | null = null;
    private loaded = false;
    private pending: Promise<Tokens> | null = null;

    constructor(private readonly o: SessionOptions) {}

    private async post(path: string, body: unknown, token?: string): Promise<{ status: number; data: any }> {
        const abort = new AbortController();
        const timer = setTimeout(() => abort.abort(), this.o.timeoutMs);
        try {
            const res = await this.o.fetch(`${this.o.baseUrl}${path}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
                body: JSON.stringify(body),
                signal: abort.signal,
            });
            const data = await res.json().catch(() => null);
            return { status: res.status, data };
        } catch {
            throw new StoreError('network', true);
        } finally {
            clearTimeout(timer);
        }
    }

    private toTokens(status: number, data: any): Tokens {
        if (status >= 400 || typeof data?.access_token !== 'string' || typeof data?.refresh_token !== 'string') {
            const retryable = status === 429 || status >= 500 || status < 400;
            throw new StoreError(typeof data?.message === 'string' ? data.message : `auth_${status}`, retryable, status);
        }
        const seconds = typeof data.expires_in === 'number' ? data.expires_in : 3600;
        return { access: data.access_token, refresh: data.refresh_token, expiresAt: this.o.now() + seconds * 1000 };
    }

    private async keep(tokens: Tokens | null) {
        this.tokens = tokens;
        if (tokens) await this.o.store.set(KEY, tokens);
        else await this.o.store.remove(KEY);
    }

    private async signUp() {
        const { status, data } = await this.post('/auth/v1/signup', {});
        await this.keep(this.toTokens(status, data));
    }

    // いま使えるトークン。無ければ登録し、切れそうなら更新する（同時に呼ばれても 1 回だけ）
    private current(renew: boolean): Promise<Tokens> {
        if (this.pending) return this.pending;
        this.pending = (async () => {
            if (!this.loaded) {
                const saved = await this.o.store.get<Tokens>(KEY);
                if (saved && typeof saved.access === 'string' && typeof saved.refresh === 'string' && typeof saved.expiresAt === 'number') this.tokens = saved;
                this.loaded = true;
            }
            if (!this.tokens) {
                await this.signUp();
            } else if (renew || this.tokens.expiresAt - RENEW_BEFORE_MS < this.o.now()) {
                const { status, data } = await this.post('/auth/v1/token?grant_type=refresh_token', { refresh_token: this.tokens.refresh });
                if (status === 400 || status === 401 || status === 403) {
                    // この ID はもう使えない（外された端末・サーバー側で無効になった）。端末側の状態を片付けて作り直す
                    await this.keep(null);
                    await this.o.onReset();
                    await this.signUp();
                } else {
                    await this.keep(this.toTokens(status, data));
                }
            }
            return this.tokens as Tokens;
        })().finally(() => {
            this.pending = null;
        });
        return this.pending;
    }

    // RPC を呼ぶ。HTTP 400 以上は StoreError（retryable で、あとでやり直すものか拒否されたものかを分ける）
    async rpc<T>(fn: string, args: Record<string, unknown>): Promise<T> {
        for (let attempt = 0; attempt < 2; attempt++) {
            const tokens = await this.current(attempt > 0);
            const { status, data } = await this.post(`/rest/v1/rpc/${fn}`, args, tokens.access);
            if (status === 401 && attempt === 0) continue;
            if (status >= 400) {
                const retryable = status === 429 || status >= 500;
                throw new StoreError(typeof data?.message === 'string' ? data.message : `http_${status}`, retryable, status);
            }
            return data as T;
        }
        throw new StoreError('unauthorized', true, 401);
    }

    // ID を捨てる（次に呼ぶときに作り直す）。端末を外したあとに使う
    async forget() {
        this.loaded = true;
        await this.keep(null);
        await this.o.onReset();
    }
}
