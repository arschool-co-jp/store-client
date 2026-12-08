// ランキングの期間（日本時間）。期間はサーバーの受信時刻で決まる。ここは、端末側の覚え書き（その日の自己ベスト・キャッシュ）に使う。
export type Period = 'today' | 'yesterday' | 'month' | 'lastMonth' | 'all';
export const PERIODS: readonly Period[] = ['today', 'yesterday', 'month', 'lastMonth', 'all'];

const JST = 9 * 60 * 60 * 1000;
const two = (n: number) => String(n).padStart(2, '0');

export function dayKey(t: number): string {
    const d = new Date(t + JST);
    return `${d.getUTCFullYear()}-${two(d.getUTCMonth() + 1)}-${two(d.getUTCDate())}`;
}
