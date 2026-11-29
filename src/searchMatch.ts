/**
 * Outline-aware matching for the fuzzy finder.
 *
 * A result is one tagged bullet (the "entry") with its whole subtree. Each line in that
 * subtree is a candidate for the line shown under the result. Query words may be spread
 * across the candidate's own line, its ancestors, its descendants and the text of the
 * section or block it links to, so `sweeney response` finds the `[[#Response on Zillow]]`
 * line filed under `2904 Sweeney marketing`. Words found anywhere other than the line
 * itself count for less, so a line that holds every word still ranks first.
 *
 * Pure on purpose: no Obsidian imports, so `searchMatch.check.ts` runs under plain node.
 */

/** How well one query word matches one piece of text. */
export const QUALITY = {
    none: 0,
    /** inside a word: `eene` in `sweeney` */
    substring: 1,
    /** start of a word: `swee` in `sweeney` */
    prefix: 2,
    /** a whole word: `sweeney` */
    word: 3,
} as const;

/**
 * Discount for a word found somewhere other than the candidate line.
 *
 * Ancestors are the filing (`2904 Sweeney marketing` above the link), linked text is the
 * content the line stands for, descendants are detail written under it. All three are
 * real evidence, all weaker than the line itself. Discounts stack: a word in a child's
 * linked section counts `descendant * linked`. Ancestors outweigh descendants, so when the
 * same words sit on a parent and a child, the deeper (more specific) line is the one shown.
 */
export const WEIGHT = {
    self: 1,
    linked: 0.8,
    ancestor: 0.7,
    descendant: 0.6,
} as const;

/** Points per unit of weighted quality. Sized so text relevance dwarfs the tie-breakers. */
const POINTS = 100;
/** Extra for a line that holds every query word by itself. */
export const SAME_LINE_BONUS = 150;

export interface MatchOptions {
    /**
     * Weakest match that counts. The tag-scoped search accepts substrings, as it always
     * has; the vault-wide search asks for at least a word prefix so short queries stay quiet.
     */
    minQuality?: number;
}

export interface OutlineMatch {
    /** index into the entry's lines of the line to show */
    index: number;
    score: number;
    /** true when the line alone holds every query word */
    sameLine: boolean;
    /** true when at least one word was found only in the line's linked text */
    viaLink: boolean;
}

/** Splits a query into unique lowercase words. */
export function tokenize(query: string): string[] {
    return Array.from(new Set(query.toLowerCase().split(/\s+/).filter(Boolean)));
}

const WORD_CHAR = /[\p{L}\p{N}_]/u;

/** Best quality of `token` anywhere in `text` (both lowercase). */
export function matchQuality(token: string, text: string | null | undefined): number {
    if (!text || !token) return QUALITY.none;
    let best: number = QUALITY.none;
    let from = 0;
    while (from <= text.length) {
        const at = text.indexOf(token, from);
        if (at < 0) break;
        const startsWord = at === 0 || !WORD_CHAR.test(text[at - 1]);
        if (startsWord) {
            const after = text[at + token.length];
            const endsWord = after === undefined || !WORD_CHAR.test(after);
            if (endsWord) return QUALITY.word;
            best = QUALITY.prefix;
        } else if (best < QUALITY.substring) {
            best = QUALITY.substring;
        }
        from = at + 1;
    }
    return best;
}

/**
 * Depth of each line, for an outline flattened in pre-order. A missing or short array
 * means "root plus flat children", which is what callers had before depths were kept.
 */
function resolveDepths(count: number, depths?: readonly number[]): number[] {
    if (depths && depths.length === count) return depths.slice();
    return Array.from({ length: count }, (_, i) => (i === 0 ? 0 : 1));
}

/**
 * Finds the best line in one entry for the query, or null when the entry does not match.
 *
 * `lines` and `linked` must be lowercase. A line is only a candidate when at least one
 * word hits the line itself or its linked text; otherwise a broad parent such as a naked
 * `#investing` bullet would "match" by pooling words from unrelated children, and the
 * child that actually holds them is the better line to show anyway.
 */
export function matchOutline(
    tokens: readonly string[],
    lines: readonly string[],
    depths?: readonly number[],
    linked?: readonly (string | null | undefined)[],
    options: MatchOptions = {}
): OutlineMatch | null {
    const count = lines.length;
    if (!count) return null;
    if (!tokens.length) return { index: 0, score: 0, sameLine: true, viaLink: false };

    const minQuality = options.minQuality ?? QUALITY.substring;
    const depth = resolveDepths(count, depths);
    const floor = (q: number) => (q >= minQuality ? q : QUALITY.none);

    // own[t][i]: token t against line i. link[t][i]: against line i's linked text.
    // here[t][i]: the best of the two, with the link discount applied.
    const own: number[][] = tokens.map(token => lines.map(line => floor(matchQuality(token, line))));
    const link: number[][] = tokens.map(token =>
        lines.map((_, i) => floor(matchQuality(token, linked?.[i] ?? null))));
    const here: number[][] = tokens.map((_, t) =>
        lines.map((__, i) => Math.max(own[t][i] * WEIGHT.self, link[t][i] * WEIGHT.linked)));

    // Best `here` among ancestors, in one pre-order pass with a depth-indexed stack.
    const above: number[][] = tokens.map(() => new Array(count).fill(0));
    // Best `here` among descendants, in one reverse pass.
    const below: number[][] = tokens.map(() => new Array(count).fill(0));

    for (let t = 0; t < tokens.length; t++) {
        const chain: number[] = []; // running max from the root down to each open depth
        for (let i = 0; i < count; i++) {
            chain.length = Math.min(chain.length, depth[i]);
            above[t][i] = chain.length ? chain[chain.length - 1] : 0;
            chain.push(Math.max(above[t][i], here[t][i]));
        }

        // Walking backwards, everything after i with greater depth (until depth <= d) is
        // i's subtree. A node at depth d truncates `pending` to d + 1, which drops the
        // deeper entries a following sibling left behind, so pending[k > d] holds only
        // i's own descendants by the time i is reached.
        const pending: number[] = [];
        for (let i = count - 1; i >= 0; i--) {
            const d = depth[i];
            let best = 0;
            for (let k = d + 1; k < pending.length; k++) best = Math.max(best, pending[k]);
            pending.length = Math.min(pending.length, d + 1);
            below[t][i] = best;
            while (pending.length <= d) pending.push(0);
            pending[d] = Math.max(pending[d], here[t][i], best);
        }
    }

    let result: OutlineMatch | null = null;
    for (let i = 0; i < count; i++) {
        let score = 0;
        let anchored = false;
        let sameLine = true;
        let viaLink = false;
        let ok = true;

        for (let t = 0; t < tokens.length; t++) {
            const viaLinked = link[t][i] * WEIGHT.linked;
            const best = Math.max(
                here[t][i],
                above[t][i] * WEIGHT.ancestor,
                below[t][i] * WEIGHT.descendant
            );
            if (best <= 0) { ok = false; break; }

            if (own[t][i] > 0 || link[t][i] > 0) anchored = true;
            if (own[t][i] === 0) sameLine = false;
            if (own[t][i] === 0 && best === viaLinked) viaLink = true;
            score += best * POINTS;
        }
        if (!ok || !anchored) continue;

        if (sameLine) score += SAME_LINE_BONUS;
        // Tie-breakers worth less than one quality step: shorter lines, then shallower ones.
        score -= Math.min(lines[i].length, 200) / 10;
        score -= depth[i];

        if (!result || score > result.score) {
            result = { index: i, score, sameLine, viaLink };
        }
    }
    return result;
}

/**
 * Picks the best stretch of `text` around the first query hit, for showing why a
 * linked section matched.
 */
export function excerptAround(text: string, tokens: readonly string[], width = 120): string {
    const flat = text.replace(/\s+/g, ' ').trim();
    if (flat.length <= width) return flat;
    const lowered = flat.toLowerCase();
    let at = -1;
    for (const token of tokens) {
        const hit = lowered.indexOf(token);
        if (hit >= 0 && (at < 0 || hit < at)) at = hit;
    }
    if (at < 0) return flat.slice(0, width).trimEnd() + '…';
    const start = Math.max(0, at - Math.floor(width / 3));
    const end = Math.min(flat.length, start + width);
    return (start > 0 ? '…' : '') + flat.slice(start, end).trim() + (end < flat.length ? '…' : '');
}
