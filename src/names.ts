// なまえの判定。サーバーと同じ規則（入力の時点で言い直してもらうため）。サーバーだけが持つ言葉もあるので、最後の判定はサーバー。
import { NG_CONTAINS, NG_EXACT } from './ngwords.js';

export const NAME_MAX = 10;
export const DEFAULT_NAME = 'ななし';

// 全角・半角をそろえる → 小文字 → カタカナをひらがなに → ひらがな・漢字・英数字以外を除く
export function normalizeName(text: string): string {
    return text
        .normalize('NFKC')
        .toLowerCase()
        .replace(/[ァ-ヶ]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0x60))
        .replace(/[^ぁ-ゖ一-龯々a-z0-9]/g, '');
}

// 制御文字を除き、前後の空白を除き、続く空白を 1 つにする
export function cleanName(raw: string): string {
    return raw.replace(/[\u0000-\u001f\u007f]/g, '').trim().replace(/\s+/g, ' ');
}

// 使ってよいなまえなら、整えたなまえを返す。だめなら null
export function checkName(raw: string): string | null {
    const name = cleanName(raw);
    if (name === '') return null;
    if (Array.from(name).length > NAME_MAX) return null;
    if (/https?:|www\.|\.(com|net|org|jp)\b|@/i.test(name.normalize('NFKC'))) return null;
    if (/\d{6,}/.test(name.normalize('NFKC').replace(/[\s\-‐ー]/g, ''))) return null;
    const n = normalizeName(name);
    const bad =
        NG_CONTAINS.some(w => w !== '' && n.includes(w)) ||
        NG_EXACT.some(w => w !== '' && n.length > 0 && n.length % w.length === 0 && n === w.repeat(n.length / w.length));
    return bad ? null : name;
}
