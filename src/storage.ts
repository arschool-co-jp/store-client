// 保存先。既定はブラウザの localStorage。使えない・書けないときも例外を外に出さない（ゲームは遊べるままにする）。
// 同期・非同期のどちらの保存先も渡せる（React Native の AsyncStorage など）。
export type StorageLike = {
    getItem(key: string): string | null | Promise<string | null>;
    setItem(key: string, value: string): void | Promise<void>;
    removeItem(key: string): void | Promise<void>;
};

export function memoryStorage(): StorageLike {
    const map = new Map<string, string>();
    return {
        getItem: key => map.get(key) ?? null,
        setItem: (key, value) => void map.set(key, value),
        removeItem: key => void map.delete(key),
    };
}

export function defaultStorage(): StorageLike {
    try {
        const ls = (globalThis as { localStorage?: StorageLike }).localStorage;
        if (ls) return ls;
    } catch {
        // localStorage に触るだけで例外になるブラウザ設定がある
    }
    return memoryStorage();
}

// JSON で読み書きする。保存先が使えない（読めない・書けない）ときは、メモリに持って動き続ける（ページを閉じると消える）。
// 例外は外に出さない
export class Store {
    private readonly memory = new Map<string, string>();

    constructor(
        private readonly storage: StorageLike,
        private readonly prefix: string,
    ) {}

    async get<T>(key: string): Promise<T | null> {
        let text = this.memory.get(key) ?? null;
        if (text === null) {
            try {
                text = await this.storage.getItem(this.prefix + key);
            } catch {
                text = null;
            }
        }
        try {
            return text === null ? null : (JSON.parse(text) as T);
        } catch {
            return null;
        }
    }

    // 保存先に書けたら true（書けなくても、このページのあいだはメモリから読める）
    async set(key: string, value: unknown): Promise<boolean> {
        const text = JSON.stringify(value);
        try {
            await this.storage.setItem(this.prefix + key, text);
            this.memory.delete(key);
            return true;
        } catch {
            this.memory.set(key, text);
            return false;
        }
    }

    async remove(key: string): Promise<void> {
        this.memory.delete(key);
        try {
            await this.storage.removeItem(this.prefix + key);
        } catch {
            // 消せなくても続ける
        }
    }
}
