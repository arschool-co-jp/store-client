import { beforeEach, describe, expect, it } from 'vitest';
import { checkName, createStoreClient, formatCode, memoryStorage, StoreError, type SaveData, type StorageLike, type StoreClient } from '../src/index';
import { FakeServer } from './fake';

let server: FakeServer;
let clock: number;

// 端末 1 台ぶん（保存先・セーブ・クライアント）
function device(options: { storage?: StorageLike; choose?: 'local' | 'remote' } = {}) {
    const storage = options.storage ?? memoryStorage();
    const d = {
        storage,
        save: { v: 1, best: 0, save: { points: 0 } } as SaveData,
        resets: 0,
        choices: 0,
        client: null as unknown as StoreClient,
        open() {
            // ページを開き直す（メモリ上の状態を捨てて、保存先だけを引き継ぐ）
            d.client = createStoreClient({ gameId: 'sandbox', storage, fetch: server.fetch, now: () => clock, onIdentityReset: () => void d.resets++ });
            d.client.sync.configure({
                read: () => structuredClone(d.save),
                write: data => void (d.save = structuredClone(data)),
                choose: () => {
                    d.choices++;
                    return options.choose ?? 'remote';
                },
            });
            return d;
        },
    };
    return d.open();
}

const run = (score: number) => ({ score, drops: Math.ceil(score / 240), durationMs: 60_000 });

async function link(a: ReturnType<typeof device>, b: ReturnType<typeof device>) {
    const issued = await a.client.transfer.issue(a.save);
    if (!issued.ok) throw new Error(issued.reason);
    const received = await b.client.transfer.receive(issued.code, save => void (b.save = structuredClone(save)));
    expect(received).toEqual({ ok: true, linked: true });
    return issued.code;
}

beforeEach(() => {
    server = new FakeServer();
    clock = Date.parse('2026-12-01T03:00:00Z');
});

describe('認証', () => {
    it('初めての呼び出しで登録し、トークンを保存して使い回す', async () => {
        const d = device();
        await d.client.ranking.board('all');
        await d.client.ranking.board('today');
        expect(server.count('/auth/v1/signup')).toBe(1);
        d.open();
        await d.client.ranking.board('all');
        expect(server.count('/auth/v1/signup')).toBe(1);
    });

    it('期限が近いトークンは、呼び出しの前に更新する', async () => {
        const d = device();
        await d.client.ranking.board('all');
        clock += 3600_000;
        await d.client.ranking.board('today');
        expect(server.count('/auth/v1/token')).toBe(1);
        expect(server.count('/auth/v1/signup')).toBe(1);
    });

    it('401 のときは、更新して 1 回だけやり直す', async () => {
        const d = device();
        await d.client.ranking.board('all');
        server.expireAccess = true;
        expect((await d.client.ranking.board('today')).entries).toEqual([]);
        expect(server.count('/auth/v1/token')).toBe(1);
        expect(d.resets).toBe(0);
    });

    it('更新も 401 なら、ID を作り直して続ける（エラーにしない）。端末側の結びつきは外れる', async () => {
        const a = device();
        const b = device();
        await link(a, b);
        expect(await b.client.sync.isLinked()).toBe(true);
        server.invalidateAll();
        expect((await b.client.ranking.board('all', { force: true })).myRank).toBeNull();
        expect(server.count('/auth/v1/signup')).toBe(3);
        expect(b.resets).toBe(1);
        expect(await b.client.sync.isLinked()).toBe(false);
        expect(b.save).toEqual(a.save); // 端末のセーブには触らない
    });

    it('更新が 429・5xx・通信エラーのときは、ID を捨てない', async () => {
        for (const status of [429, 503, 0]) {
            const d = device();
            await d.client.ranking.board('all');
            clock += 3600_000;
            server.fail('/auth/v1/token', status);
            await expect(d.client.ranking.board('today')).rejects.toMatchObject({ retryable: true });
            expect(d.resets).toBe(0);
            expect((await d.client.ranking.board('today')).entries).toEqual([]);
        }
        expect(server.count('/auth/v1/signup')).toBe(3);
    });

    it('同時に呼んでも、登録は 1 回だけ', async () => {
        const d = device();
        await Promise.all([d.client.ranking.board('all'), d.client.ranking.board('today'), d.client.ranking.board('month')]);
        expect(server.count('/auth/v1/signup')).toBe(1);
    });
});

describe('記録の送信', () => {
    it('その日の自己ベストを超えたときだけ送る。記録ごとに ID を付ける', async () => {
        const d = device();
        expect(await d.client.ranking.report(run(240), 'たろう')).toBe('sent');
        expect(await d.client.ranking.report(run(240))).toBe('skipped');
        expect(await d.client.ranking.report(run(100))).toBe('skipped');
        expect(await d.client.ranking.report(run(480))).toBe('sent');
        const sent = server.calls.filter(c => c.path.endsWith('submit_run'));
        expect(sent.map(c => c.body.p_score)).toEqual([240, 480]);
        expect(sent[0]!.body).toMatchObject({ p_drops: 1, p_duration_ms: 60_000, p_name: 'たろう' });
        expect(sent[0]!.body.p_run_id).toMatch(/^[0-9a-f-]{36}$/);
        expect(sent[0]!.body.p_run_id).not.toBe(sent[1]!.body.p_run_id);
    });

    it('日付（日本時間）が変わったら、また送る', async () => {
        const d = device();
        await d.client.ranking.report(run(480));
        clock = Date.parse('2026-12-01T15:00:00Z'); // 日本時間 12/2 0:00
        expect(await d.client.ranking.report(run(240))).toBe('sent');
    });

    it('つながらない・429・5xx のときは端末に残し、あとで同じ ID で送り直す', async () => {
        for (const status of [0, 429, 503]) {
            server = new FakeServer();
            const d = device();
            await d.client.ranking.board('all');
            server.fail('submit_run', status);
            expect(await d.client.ranking.report(run(240))).toBe('queued');
            d.open(); // ページを開き直しても残っている
            await d.client.start();
            const sent = server.calls.filter(c => c.path.endsWith('submit_run'));
            expect(sent.map(c => c.status)).toEqual([status, 200]);
            expect(sent[0]!.body.p_run_id).toBe(sent[1]!.body.p_run_id);
            expect(server.board().map(p => p.best)).toEqual([240]);
        }
    });

    it('サーバーが拒否した記録（ありえない記録）は送り直さない', async () => {
        const d = device();
        expect(await d.client.ranking.report(run(245))).toBe('dropped');
        await d.client.start();
        expect(server.count('submit_run')).toBe(1);
    });

    it('送り待ちは 1 日 1 件（いちばん高いもの）。24 時間を過ぎたら捨てる', async () => {
        const d = device();
        await d.client.ranking.board('all');
        server.fail('submit_run', 503, 2);
        expect(await d.client.ranking.report(run(240))).toBe('queued');
        expect(await d.client.ranking.report(run(480))).toBe('queued');
        await d.client.ranking.flush();
        expect(server.board().map(p => p.best)).toEqual([480]);

        server.fail('submit_run', 0);
        clock += 60_000;
        expect(await d.client.ranking.report(run(720))).toBe('queued');
        clock += 25 * 3600_000;
        await d.client.ranking.flush();
        expect(server.board().map(p => p.best)).toEqual([480]);
    });
});

describe('ランキング・なまえ', () => {
    it('同じ期間は 5 分使い回す。自分の記録が届いたら取り直す', async () => {
        const d = device();
        await d.client.ranking.board('all');
        await d.client.ranking.board('all');
        expect(server.count('get_board')).toBe(1);
        clock += 5 * 60_000;
        await d.client.ranking.board('all');
        expect(server.count('get_board')).toBe(2);
        await d.client.ranking.report(run(240));
        const b = await d.client.ranking.board('all');
        expect(server.count('get_board')).toBe(3);
        expect(b).toMatchObject({ myRank: 1, myScore: 240, entries: [{ me: true, score: 240 }] });
    });

    it('なまえ: サーバーが整えたなまえを返す。使えないなまえは ng、つながらないときは network', async () => {
        const d = device();
        expect(await d.client.ranking.setName(' たろう ')).toEqual({ ok: true, name: 'たろう' });
        expect(await d.client.ranking.setName('だめ')).toEqual({ ok: false, reason: 'ng' });
        server.fail('set_name', 0);
        expect(await d.client.ranking.setName('じろう')).toEqual({ ok: false, reason: 'network' });
    });

    it('checkName はサーバーと同じ規則', () => {
        expect(checkName('  たろう  ')).toBe('たろう');
        expect(checkName('')).toBeNull();
        expect(checkName('あ'.repeat(11))).toBeNull();
        expect(checkName('example.com')).toBeNull();
        expect(checkName('09012345678')).toBeNull();
        expect(checkName('バカ')).toBeNull();
        expect(checkName('ばかばか')).toBeNull();
        expect(checkName('ばかんす')).toBe('ばかんす');
        expect(checkName('<b>あ</b>')).toBe('<b>あ</b>'); // 表示する側で、文字として出すこと
    });
});

describe('引き継ぎ', () => {
    it('コードを出す → 確かめる → 受け取る → 端末に保存 → 確定。2 台が同じプレイヤーになる', async () => {
        const a = device();
        const b = device();
        a.save = { v: 1, best: 240, save: { points: 5 } };
        await a.client.ranking.report(run(240));
        const issued = await a.client.transfer.issue(a.save);
        if (!issued.ok) throw new Error('issue');
        expect(formatCode(issued.code)).toMatch(/^\d{4} \d{4} \d{4}$/);
        expect(await b.client.transfer.preview('000000000000')).toEqual({ ok: false, reason: 'not_found' });
        expect(await b.client.transfer.preview(formatCode(issued.code))).toMatchObject({ ok: true, summary: { best: 240 } });
        expect(await a.client.transfer.preview(issued.code)).toEqual({ ok: false, reason: 'same_device' });
        const before = server.calls.length;
        expect(await b.client.transfer.receive(issued.code, save => void (b.save = save))).toEqual({ ok: true, linked: true });
        expect(server.calls.slice(before).map(c => c.path.split('/').pop())).toEqual(['claim_transfer', 'confirm_transfer', 'get_save']);
        expect(b.save).toEqual(a.save);
        expect((await b.client.ranking.board('all')).entries).toEqual([expect.objectContaining({ me: true, score: 240 })]);
        expect(await b.client.sync.isLinked()).toBe(true);
    });

    it('端末への保存に失敗したら、確定を送らない', async () => {
        const a = device();
        const b = device();
        const issued = await a.client.transfer.issue(a.save);
        if (!issued.ok) throw new Error('issue');
        const r = await b.client.transfer.receive(issued.code, () => {
            throw new Error('quota');
        });
        expect(r).toEqual({ ok: false, reason: 'save_failed' });
        expect(server.count('confirm_transfer')).toBe(0);
        expect(await b.client.sync.isLinked()).toBe(false);
    });

    it('確定が届かなかったら、コードを端末に残して、次に開いたときに送り直す', async () => {
        const a = device();
        const b = device();
        a.save = { v: 1, best: 240, save: { points: 5 } };
        const issued = await a.client.transfer.issue(a.save);
        if (!issued.ok) throw new Error('issue');
        await b.client.ranking.board('all');
        server.fail('confirm_transfer', 0);
        expect(await b.client.transfer.receive(issued.code, save => void (b.save = save))).toEqual({ ok: true, linked: false });
        expect(await b.client.sync.isLinked()).toBe(false);
        b.open();
        await b.client.start();
        expect(server.count('confirm_transfer')).toBe(2);
        expect(await b.client.sync.isLinked()).toBe(true);
        expect(await b.client.transfer.resume()).toBe('none');
    });

    it('この端末を外すと、ID を作り直す。もう一方は 1 台の状態に戻る（中身はそのまま）', async () => {
        const a = device();
        const b = device();
        expect(await a.client.transfer.unlink()).toEqual({ ok: false, reason: 'last_device' });
        await link(a, b);
        expect(await a.client.sync.check({ force: true })).toBe('unchanged'); // a も結びつきに気づいている
        expect(await b.client.transfer.unlink()).toEqual({ ok: true });
        expect(b.resets).toBe(1);
        expect(await b.client.sync.isLinked()).toBe(false);
        await b.client.ranking.board('all', { force: true }); // 新しい ID で続けられる
        expect(server.count('/auth/v1/signup')).toBe(3);
        const kept = structuredClone(a.save);
        expect(await a.client.sync.check({ force: true })).toBe('unlinked');
        expect(await a.client.sync.isLinked()).toBe(false);
        expect(a.save).toEqual(kept);
    });
});

describe('セーブの同期', () => {
    it('結びついていない端末は、確かめるだけで何も送らない', async () => {
        const d = device();
        expect(await d.client.sync.check({ force: true })).toBe('not_linked');
        expect(await d.client.sync.push()).toBe('not_linked');
        expect(server.count('put_save')).toBe(0);
    });

    it('コードを出したあとに進めた分は、結びついたあとの最初の確認で送る（消えない）', async () => {
        const a = device();
        const b = device();
        a.save = { v: 1, best: 240, save: { points: 5 } };
        const issued = await a.client.transfer.issue(a.save);
        if (!issued.ok) throw new Error('issue');
        a.save = { v: 1, best: 480, save: { points: 9 } }; // 出したあとに進めた
        await b.client.transfer.receive(issued.code, save => void (b.save = save));
        expect(b.save).toMatchObject({ best: 240 });

        expect(await a.client.sync.check({ force: true })).toBe('pushed');
        expect(a.save).toMatchObject({ best: 480 });
        expect(a.choices).toBe(0);
        expect(await b.client.sync.check({ force: true })).toBe('pulled');
        expect(b.save).toMatchObject({ best: 480 });
    });

    it('コードを出したあと何も変えていなければ、最初の確認では何も送らない', async () => {
        const a = device();
        const b = device();
        await link(a, b);
        expect(await a.client.sync.check({ force: true })).toBe('unchanged');
        expect(server.count('put_save')).toBe(0);
    });

    it('片方だけで遊ぶと、もう一方は確認なしに取り込む', async () => {
        const a = device();
        const b = device();
        await link(a, b);
        await a.client.sync.check({ force: true });
        b.save = { v: 1, best: 720, save: { points: 20 } };
        expect(await b.client.sync.push()).toBe('pushed');
        expect(await b.client.sync.push()).toBe('unchanged');
        expect(await a.client.sync.check({ force: true })).toBe('pulled');
        expect(a.save).toMatchObject({ best: 720 });
        expect(a.choices).toBe(0);
    });

    it('両方で変えたら、利用者に選んでもらう（とりこむ）', async () => {
        const a = device({ choose: 'remote' });
        const b = device();
        await link(a, b);
        await a.client.sync.check({ force: true });
        b.save = { v: 1, best: 720, save: { points: 20 } };
        await b.client.sync.push();
        a.save = { v: 1, best: 300, save: { points: 7 } };
        expect(await a.client.sync.check({ force: true })).toBe('pulled');
        expect(a.choices).toBe(1);
        expect(a.save).toMatchObject({ best: 720 });
    });

    it('両方で変えたら、利用者に選んでもらう（この端末）。もう一方は次に取り込む', async () => {
        const a = device({ choose: 'local' });
        const b = device();
        await link(a, b);
        await a.client.sync.check({ force: true });
        b.save = { v: 1, best: 720, save: { points: 20 } };
        await b.client.sync.push();
        a.save = { v: 1, best: 300, save: { points: 7 } };
        expect(await a.client.sync.check({ force: true })).toBe('pushed');
        expect(a.choices).toBe(1);
        expect(await b.client.sync.check({ force: true })).toBe('pulled');
        expect(b.save).toMatchObject({ best: 300 });
    });

    it('同時に遊んで、あとから送った側は conflict になり、選ぶ', async () => {
        const a = device();
        const b = device({ choose: 'remote' });
        await link(a, b);
        await a.client.sync.check({ force: true });
        a.save = { v: 1, best: 500, save: { points: 1 } };
        b.save = { v: 1, best: 600, save: { points: 2 } };
        expect(await a.client.sync.push()).toBe('pushed');
        expect(await b.client.sync.push()).toBe('pulled');
        expect(b.choices).toBe(1);
        expect(b.save).toMatchObject({ best: 500 });
    });

    it('送れなかった分は、次の機会に送る', async () => {
        const a = device();
        const b = device();
        await link(a, b);
        await a.client.sync.check({ force: true });
        a.save = { v: 1, best: 500, save: { points: 1 } };
        server.fail('put_save', 503);
        expect(await a.client.sync.push()).toBe('offline');
        expect(await a.client.sync.push()).toBe('pushed');
        expect(await b.client.sync.check({ force: true })).toBe('pulled');
    });

    it('前の確認から 1 分たっていなければ呼ばない（force は必ず呼ぶ）', async () => {
        const a = device();
        const b = device();
        await link(a, b);
        await a.client.sync.check({ force: true });
        const n = server.count('get_save');
        expect(await a.client.sync.check()).toBe('skipped');
        clock += 59_000;
        expect(await a.client.sync.check()).toBe('skipped');
        expect(server.count('get_save')).toBe(n);
        clock += 2_000;
        expect(await a.client.sync.check()).toBe('unchanged');
        expect(await a.client.sync.check({ force: true })).toBe('unchanged');
        expect(server.count('get_save')).toBe(n + 2);
    });

    it('キーの順番が違うだけなら、変わっていないとみなす', async () => {
        const a = device();
        const b = device();
        a.save = { v: 1, best: 240, save: { points: 5, skins: ['a', 'b'] } };
        await link(a, b);
        await a.client.sync.check({ force: true });
        a.save = { save: { skins: ['a', 'b'], points: 5 }, best: 240, v: 1 };
        expect(await a.client.sync.push()).toBe('unchanged');
    });
});

describe('保存先・API が使えないとき', () => {
    it('保存先が読めない・書けないときも、例外にしない', async () => {
        const broken: StorageLike = {
            getItem: () => {
                throw new Error('denied');
            },
            setItem: () => {
                throw new Error('quota');
            },
            removeItem: () => {
                throw new Error('denied');
            },
        };
        const d = device({ storage: broken });
        expect(await d.client.ranking.report(run(240))).toBe('sent');
        expect((await d.client.ranking.board('all')).myScore).toBe(240);
        await d.client.start();
    });

    it('API が止まっていても、start は例外にしない。呼び出しは StoreError（あとでやり直せる）', async () => {
        server.fail('/', 0, 100);
        const d = device();
        await d.client.start();
        await expect(d.client.ranking.board('all')).rejects.toBeInstanceOf(StoreError);
        expect(await d.client.ranking.report(run(240))).toBe('queued');
        expect(await d.client.transfer.issue(d.save)).toEqual({ ok: false, reason: 'network' });
    });

    it('gameId の形が違えば、作るときにわかる', () => {
        expect(() => createStoreClient({ gameId: 'Bad ID' })).toThrow();
        expect(createStoreClient({ gameId: 'sandbox', environment: 'production', storage: memoryStorage() }).baseUrl).toBe('https://store.arschool.net/sandbox');
        expect(createStoreClient({ gameId: 'sandbox', storage: memoryStorage() }).baseUrl).toBe('https://store-stg.arschool.net/sandbox');
    });
});

describe('版', () => {
    it('VERSION は package.json の版と同じ', async () => {
        const { VERSION } = await import('../src/index');
        const pkg = JSON.parse(await (await import('node:fs/promises')).readFile(new URL('../package.json', import.meta.url), 'utf8'));
        expect(VERSION).toBe(pkg.version);
    });
});

describe('0.2.0 で足した・変えたこと', () => {
    it('端末への保存は済んだが確定を断られたら confirm_failed（受け取りの失敗と分ける）', async () => {
        const a = device();
        const b = device();
        const issued = await a.client.transfer.issue(a.save);
        if (!issued.ok) throw new Error('issue');
        await b.client.ranking.board('all');
        server.fail('confirm_transfer', 400); // サーバーが拒否した
        let applied = false;
        const r = await b.client.transfer.receive(issued.code, () => void (applied = true));
        expect(r).toEqual({ ok: false, reason: 'confirm_failed' });
        expect(applied).toBe(true);
        expect(await b.client.transfer.resume()).toBe('none'); // 送り直さない
        expect(await b.client.sync.isLinked()).toBe(false);
    });

    it('開いた直後に変わる分（ログインのごほうびなど）は、start に開いたときのセーブを渡せば「端末で進めた」とみなさない', async () => {
        const a = device();
        const b = device();
        await link(a, b);
        await a.client.sync.check({ force: true });
        b.save = { v: 1, best: 720, save: { points: 20 } };
        await b.client.sync.push();

        // a を開き直す。開いた直後にスタンプでポイントが増える
        const atOpen = structuredClone(a.save);
        a.open();
        a.save = { ...structuredClone(atOpen), save: { points: 1 } };
        await a.client.start(null, { local: atOpen });
        expect(a.choices).toBe(0);
        expect(a.save).toMatchObject({ best: 720 }); // 確認なしに取り込んだ

        // 渡さないと、両方で進めたとみなして選ばせる
        b.save = { v: 1, best: 900, save: { points: 30 } };
        await b.client.sync.push();
        a.open();
        a.save = { ...structuredClone(a.save), save: { points: 2 } };
        await a.client.start(null);
        expect(a.choices).toBe(1);
    });

    it('開いたときのセーブを渡しても、端末だけが進めていた分は送る', async () => {
        const a = device();
        const b = device();
        await link(a, b);
        await a.client.sync.check({ force: true });
        a.save = { v: 1, best: 500, save: { points: 9 } };
        const atOpen = structuredClone(a.save);
        a.open();
        expect(await a.client.sync.check({ force: true, local: atOpen })).toBe('pushed');
        expect(await b.client.sync.check({ force: true })).toBe('pulled');
        expect(b.save).toMatchObject({ best: 500 });
    });

    it('ゲーム側の write / read が例外を投げても、check / push は例外にせず error を返す（次の機会にやり直せる）', async () => {
        const a = device();
        const b = device();
        await link(a, b);
        await a.client.sync.check({ force: true });
        b.save = { v: 1, best: 720, save: { points: 20 } };
        await b.client.sync.push();
        let broken = true;
        a.client.sync.configure({
            read: () => structuredClone(a.save),
            write: data => {
                if (broken) throw new Error('quota');
                a.save = structuredClone(data);
            },
            choose: () => 'remote',
        });
        expect(await a.client.sync.check({ force: true })).toBe('error');
        expect(a.save).toMatchObject({ best: 0 });
        broken = false;
        expect(await a.client.sync.check({ force: true })).toBe('pulled');
        expect(a.save).toMatchObject({ best: 720 });

        a.client.sync.configure({
            read: () => {
                throw new Error('broken');
            },
            write: () => undefined,
            choose: () => 'remote',
        });
        expect(await a.client.sync.push()).toBe('error');
    });
});

describe('0.3.0 で足したこと（引き継ぎコードの桁数）', () => {
    it('formatCode: 6 桁は 3 桁ずつ、12 桁は 4 桁ずつ。入力の途中でも、桁数を超えても使える', () => {
        expect(formatCode('123456', 6)).toBe('123 456');
        expect(formatCode('123-456', 6)).toBe('123 456');
        expect(formatCode('1234', 6)).toBe('123 4');
        expect(formatCode('123', 6)).toBe('123');
        expect(formatCode('1234567', 6)).toBe('123 456');
        expect(formatCode('', 6)).toBe('');
        // 桁数を渡さなければ、これまでどおり 12 桁（4 桁ずつ）
        expect(formatCode('123456789012')).toBe('1234 5678 9012');
        expect(formatCode('12345')).toBe('1234 5');
        expect(formatCode('1234567890123')).toBe('1234 5678 9012');
    });

    it('codeDigits: 6 を渡すと、6 桁のコードを 3 桁ずつ表示し、区切りの入った入力で受け取れる', async () => {
        server.codeDigits = 6;
        const make = () => {
            const d = { save: { v: 1, best: 0, save: { points: 0 } } as SaveData, client: null as unknown as StoreClient };
            d.client = createStoreClient({ gameId: 'sandbox', codeDigits: 6, storage: memoryStorage(), fetch: server.fetch });
            return d;
        };
        const a = make();
        const b = make();
        expect(a.client.transfer.codeDigits).toBe(6);
        const issued = await a.client.transfer.issue(a.save);
        if (!issued.ok) throw new Error('issue');
        const shown = a.client.transfer.formatCode(issued.code);
        expect(shown).toMatch(/^\d{3} \d{3}$/);
        expect(a.client.transfer.isComplete(shown)).toBe(true);
        expect(a.client.transfer.isComplete(shown.slice(0, 5))).toBe(false);
        expect(a.client.transfer.isComplete(`${issued.code}0`)).toBe(false);
        expect(await b.client.transfer.preview(shown)).toMatchObject({ ok: true });
        expect(await b.client.transfer.receive(shown, save => void (b.save = save))).toEqual({ ok: true, linked: true });
    });

    it('codeDigits を渡さなければ 12 桁。6 と 12 のほかは受け付けない', () => {
        const client = createStoreClient({ gameId: 'sandbox', storage: memoryStorage() });
        expect(client.transfer.codeDigits).toBe(12);
        expect(client.transfer.formatCode('123456789012')).toBe('1234 5678 9012');
        expect(client.transfer.isComplete('1234 5678 9012')).toBe(true);
        expect(() => createStoreClient({ gameId: 'sandbox', codeDigits: 8 as 6, storage: memoryStorage() })).toThrow();
    });
});
