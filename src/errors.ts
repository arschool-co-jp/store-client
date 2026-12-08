// API の呼び出しの失敗。
//   retryable = true  … つながらない・混んでいる（429）・サーバーの一時的な失敗（5xx）。あとでやり直せば通る見込みがある
//   retryable = false … サーバーが拒否した（その他の 4xx）。同じ内容を送り直しても通らない
export class StoreError extends Error {
    constructor(
        public readonly code: string,
        public readonly retryable: boolean,
        public readonly status: number | null = null,
    ) {
        super(code);
        this.name = 'StoreError';
    }
}

export const isRetryable = (e: unknown) => !(e instanceof StoreError) || e.retryable;
