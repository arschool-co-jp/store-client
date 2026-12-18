// テスト用の、API のまねをするサーバー（契約のうち、クライアントの動きを確かめるのに要る部分だけ）
type Player = { pid: string; name: string; best: number; devices: Set<string>; save: { version: number; data: any } | null; runs: Set<string> };
type Code = { pid: string; uid: string; save: any; claimedBy: string | null; confirmed: boolean };

export class FakeServer {
    calls: { path: string; body: any; status: number }[] = [];
    // 次の呼び出しを失敗させる: パスに含まれる文字列 → 返す HTTP ステータス（0 は通信エラー）
    failures: { match: string; status: number; times: number }[] = [];
    private seq = 0;
    private valid = new Set<string>(); // 有効な uid
    private revoked = new Set<string>();
    private binding = new Map<string, string>(); // uid → pid
    private players = new Map<string, Player>();
    private codes = new Map<string, Code>();
    codeDigits = 12; // 出すコードの桁数
    expireAccess = false; // true のあいだ、すべての access_token を期限切れとして扱う

    fetch: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        const path = url.pathname.replace(/^\/[^/]+/, '') + url.search;
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        const auth = new Headers(init?.headers).get('Authorization');
        const failure = this.failures.find(f => path.includes(f.match) && f.times > 0);
        let status = 200;
        let data: any;
        if (failure) {
            failure.times--;
            if (failure.status === 0) {
                this.calls.push({ path, body, status: 0 });
                throw new TypeError('network');
            }
            status = failure.status;
            data = { message: status === 429 ? 'rate_limited' : status >= 500 ? 'unavailable' : 'bad_request' };
        } else {
            [status, data] = this.handle(path, body, auth);
        }
        this.calls.push({ path, body, status });
        return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
    };

    fail(match: string, status: number, times = 1) {
        this.failures.push({ match, status, times });
    }

    count(match: string) {
        return this.calls.filter(c => c.path.includes(match)).length;
    }

    // サーバー側で、すべての ID を無効にする（バックエンドの入れ替えで認証が無効になった、と同じ）
    invalidateAll() {
        this.valid.clear();
    }

    player(pid: string) {
        return this.players.get(pid)!;
    }

    board() {
        return [...this.players.values()].filter(p => p.best > 0).sort((a, b) => b.best - a.best);
    }

    private tokens(uid: string) {
        return { access_token: `a.${uid}.${++this.seq}`, refresh_token: `r.${uid}`, expires_in: 3600 };
    }

    private playerOf(uid: string): Player {
        const pid = this.binding.get(uid) ?? `pid-${uid}`;
        let p = this.players.get(pid);
        if (!p) {
            p = { pid, name: 'ななし', best: 0, devices: new Set([uid]), save: null, runs: new Set() };
            this.players.set(pid, p);
        }
        return p;
    }

    private handle(path: string, body: any, auth: string | null): [number, any] {
        if (path === '/auth/v1/signup') {
            const uid = `u${++this.seq}`;
            this.valid.add(uid);
            return [200, this.tokens(uid)];
        }
        if (path.startsWith('/auth/v1/token')) {
            const uid = String(body?.refresh_token ?? '').replace(/^r\./, '');
            if (!this.valid.has(uid) || this.revoked.has(uid)) return [401, { message: 'invalid_refresh_token' }];
            return [200, this.tokens(uid)];
        }
        const fn = /^\/rest\/v1\/rpc\/([a-z_]+)$/.exec(path)?.[1];
        if (!fn) return [404, { message: 'not_found' }];
        const uid = /^Bearer a\.([^.]+)\./.exec(auth ?? '')?.[1];
        if (!uid || !this.valid.has(uid) || this.revoked.has(uid) || this.expireAccess) {
            this.expireAccess = false; // 更新したあとの呼び出しは通す
            return [401, { message: 'invalid_token' }];
        }
        const me = this.playerOf(uid);
        switch (fn) {
            case 'submit_run': {
                if (body.p_score % 10 !== 0 || body.p_score <= 0) return [400, { message: 'implausible' }];
                if (body.p_run_id && me.runs.has(body.p_run_id)) return [200, { ok: true }];
                if (body.p_run_id) me.runs.add(body.p_run_id);
                if (typeof body.p_name === 'string') me.name = body.p_name;
                me.best = Math.max(me.best, body.p_score);
                return [200, { ok: true }];
            }
            case 'get_board': {
                const entries = this.board().map((p, i) => ({ rank: i + 1, name: p.name, score: p.best, me: p === me, pid: p.pid }));
                return [200, { entries, my_rank: me.best > 0 ? entries.find(e => e.me)!.rank : null, my_score: me.best > 0 ? me.best : null }];
            }
            case 'set_name': {
                if (String(body.p_name).includes('だめ')) return [200, { ok: false, reason: 'ng' }];
                me.name = String(body.p_name).trim();
                return [200, { ok: true, name: me.name }];
            }
            case 'report_player':
                return [200, body.p_target === me.pid ? { ok: false, reason: 'self' } : { ok: true }];
            case 'create_transfer': {
                const code = String(10 ** (this.codeDigits - 1) + ++this.seq);
                this.codes.set(code, { pid: me.pid, uid, save: body.p_save, claimedBy: null, confirmed: false });
                return [200, { ok: true, code, expires_at: '2030-01-01T00:00:00.000Z' }];
            }
            case 'preview_transfer':
            case 'claim_transfer': {
                const c = this.codes.get(String(body.p_code));
                if (!c) return [200, { ok: false, reason: 'not_found' }];
                if (c.confirmed || (c.claimedBy && c.claimedBy !== uid)) return [200, { ok: false, reason: 'used' }];
                if (c.uid === uid) return [200, { ok: false, reason: 'same_device' }];
                if (fn === 'preview_transfer') {
                    return [200, { ok: true, summary: { best: c.save.best ?? null, points: null, plays: null, name: null }, expires_at: '2030-01-01T00:00:00.000Z' }];
                }
                c.claimedBy = uid;
                return [200, { ok: true, save: c.save }];
            }
            case 'confirm_transfer': {
                const c = this.codes.get(String(body.p_code));
                if (!c || c.claimedBy !== uid) return [200, { ok: false, reason: c ? 'used' : 'not_found' }];
                if (!c.confirmed) {
                    const target = this.players.get(c.pid)!;
                    if (me !== target) {
                        target.best = Math.max(target.best, me.best);
                        me.devices.delete(uid);
                        if (me.devices.size === 0) this.players.delete(me.pid);
                        target.devices.add(uid);
                        this.binding.set(uid, target.pid);
                        if (!target.save) target.save = { version: 1, data: c.save };
                    }
                    c.confirmed = true;
                }
                return [200, { ok: true }];
            }
            case 'get_save': {
                if (me.devices.size < 2 || !me.save) return [200, { linked: false }];
                return [200, { linked: true, version: me.save.version, data: me.save.data, updated_at: '2026-12-01T00:00:00.000Z' }];
            }
            case 'put_save': {
                if (me.devices.size < 2) return [200, { ok: false, reason: 'not_linked' }];
                const current = me.save?.version ?? 0;
                if (current !== body.p_base_version) return [200, { ok: false, reason: 'conflict', version: current, data: me.save?.data ?? null }];
                me.save = { version: current + 1, data: body.p_data };
                return [200, { ok: true, version: current + 1 }];
            }
            case 'unlink_device': {
                if (me.devices.size <= 1) return [200, { ok: false, reason: 'last_device' }];
                me.devices.delete(uid);
                if (me.devices.size === 1) me.save = null;
                this.revoked.add(uid);
                return [200, { ok: true }];
            }
        }
        return [404, { message: 'not_found' }];
    }
}
