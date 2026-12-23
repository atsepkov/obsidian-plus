// calendarModel.ts
//
// Pure logic behind the calendar view: date arithmetic, the month grid, and reducing a
// daily note to the tags that got the most writing. Days are `YYYY-MM-DD` strings and
// months `YYYY-MM`, which compare and sort correctly as text. Arithmetic runs in UTC so a
// daylight-saving change can never skip or repeat a day.

import { isStitchAlias } from './blockRef';

export const MAX_DOTS = 4;

export interface CalendarBullet {
    /** 0-based line in the note */
    line: number;
    text: string;
    children: CalendarBullet[];
}

export interface DayTag {
    /** the tag as first written, with its leading # */
    tag: string;
    /** characters of text on the tagged bullets and everything nested under them */
    size: number;
    /** the tagged bullets as written, tag included */
    bullets: CalendarBullet[];
}

/* ─────────────────────────────── dates ─────────────────────────────── */

const pad = (n: number, width = 2): string => String(n).padStart(width, '0');

function toUtc(day: string): Date {
    const [y, m, d] = day.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d));
}

function fromUtc(date: Date): string {
    return `${pad(date.getUTCFullYear(), 4)}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}

export const monthOf = (day: string): string => day.slice(0, 7);

export function addDays(day: string, count: number): string {
    const date = toUtc(day);
    date.setUTCDate(date.getUTCDate() + count);
    return fromUtc(date);
}

export function addMonths(month: string, count: number): string {
    const [y, m] = month.split('-').map(Number);
    const index = y * 12 + (m - 1) + count;
    return `${pad(Math.floor(index / 12), 4)}-${pad((index % 12) + 1)}`;
}

/** Moves a day by whole months, clamping to the target month's length (Jan 31 → Feb 28). */
export function shiftDayByMonths(day: string, count: number): string {
    const month = addMonths(monthOf(day), count);
    const lastDay = Number(addDays(`${addMonths(month, 1)}-01`, -1).slice(8));
    return `${month}-${pad(Math.min(Number(day.slice(8)), lastDay))}`;
}

/**
 * Six weeks covering a month. Always six, so the list under the grid does not jump while
 * paging. `firstDayOfWeek` is 0 for Sunday, as moment's locale data reports it.
 */
export function monthGrid(month: string, firstDayOfWeek: number): string[][] {
    const first = `${month}-01`;
    const lead = (toUtc(first).getUTCDay() - firstDayOfWeek + 7) % 7;
    const start = addDays(first, -lead);
    return Array.from({ length: 6 }, (_, week) =>
        Array.from({ length: 7 }, (_, day) => addDays(start, week * 7 + day)));
}

/** The closest day strictly before (-1) or after (1) `from`. `days` may be in any order. */
export function nearestDay(days: Iterable<string>, from: string, direction: -1 | 1): string | null {
    let best: string | null = null;
    for (const day of days) {
        if (direction < 0 ? day >= from : day <= from) continue;
        if (best === null || (direction < 0 ? day > best : day < best)) best = day;
    }
    return best;
}

/* ─────────────────────────────── tags ─────────────────────────────── */

/** True when `tag` is `filter` or nested under it (`#a/b` matches `#a`), as in Obsidian. */
export function tagMatches(tag: string, filter: string): boolean {
    const t = tag.toLowerCase();
    const f = filter.toLowerCase();
    return t === f || t.startsWith(`${f}/`);
}

const TAG = /(?:^|\s)#([\p{L}\p{N}_/-]+)/gu;
const BULLET = /^(\s*)(?:[-+*]|\d+[.)])\s+(?:\[.\]\s+)?(.*)$/;
const HEADING = /^#{1,6}\s/;
const FENCE = /^\s*(?:(?:[-+*]|\d+[.)])\s+)?(`{3,}|~{3,})/;

function firstTag(text: string): string | null {
    const prose = text.replace(/`[^`]*`/g, ' ');
    for (const match of prose.matchAll(TAG)) {
        // Obsidian needs at least one non-digit, so `#1` is an issue number, not a tag.
        if (/\D/.test(match[1])) return `#${match[1]}`;
    }
    return null;
}

/** Text length without URLs, link targets or embeds, which say nothing about effort. */
function contentLength(text: string): number {
    return text
        .replace(/!?\[\[[^\]]*\]\]/g, '')
        .replace(/\]\([^)]*\)/g, ']')
        .replace(/https?:\/\/\S+/g, '')
        .trim()
        .length;
}

/** A bullet as it should read in the sidebar: link labels kept, markup and stitch glyphs dropped. */
function displayText(text: string): string {
    return text
        .replace(/!\[\[[^\]]*\]\]/g, '')
        .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
        .replace(/\[\[(?:[^\]|]*\|)?([^\]]*)\]\]/g, (_, label) => isStitchAlias(label) ? '' : label)
        .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/\s\^[\w-]+$/, '')
        .replace(/\*\*|__|~~|==/g, '')
        .replace(/(^|\s)\*(\S(?:[^*]*\S)?)\*(?=\s|$)/g, '$1$2')
        .trim();
}

/**
 * Lists a bullet and returns where its children belong. A bullet with nothing to show, such
 * as an image, is skipped and its children take its place.
 */
function addBullet(into: CalendarBullet[], line: number, body: string): CalendarBullet[] {
    const text = displayText(body);
    if (!text) return into;
    const bullet: CalendarBullet = { line, text, children: [] };
    into.push(bullet);
    return bullet.children;
}

/** Text this short is shown whole, and a comma this early leaves too little to stand on its own. */
const SHORT_TEXT = 40;
const MIN_LEAD = 20;

/** Cuts a long bullet at its first useful comma, skipping those in brackets, code and numbers. */
export function shorten(text: string): string {
    if (text.length <= SHORT_TEXT) return text;
    let depth = 0;
    let inCode = false;
    for (let i = 0; i < text.length; i++) {
        const char = text[i];
        if (char === '`') inCode = !inCode;
        else if (inCode) continue;
        else if (char === '(' || char === '[') depth++;
        else if (char === ')' || char === ']') depth = Math.max(0, depth - 1);
        else if (char === ',' && !depth && i >= MIN_LEAD && /\s/.test(text[i + 1] ?? '')) return `${text.slice(0, i)}…`;
    }
    return text;
}

/** Splits text into plain runs and tags, so tags can be drawn as pills. Code is left alone. */
export function splitTags(text: string): { text: string; isTag: boolean }[] {
    const parts: { text: string; isTag: boolean }[] = [];
    let end = 0;
    for (const match of text.matchAll(/`[^`]*`|(^|\s)(#[\p{L}\p{N}_/-]+)/gu)) {
        if (!match[2] || !/\D/.test(match[2].slice(1))) continue;
        const start = match.index + match[1].length;
        if (start > end) parts.push({ text: text.slice(end, start), isTag: false });
        parts.push({ text: match[2], isTag: true });
        end = start + match[2].length;
    }
    if (end < text.length) parts.push({ text: text.slice(end), isTag: false });
    return parts;
}

interface Frame {
    indent: number;
    /** key of the outermost tag this bullet belongs to */
    key: string | null;
    /** where bullets nested under this one are listed */
    into: CalendarBullet[];
}

/**
 * Ranks a note's tags by how much is written under them, most first.
 *
 * Content belongs to the outermost tag above it: `#claude` filed under `#obsidian-plus` is
 * work on obsidian-plus. Counting the nearest tag instead would fill the calendar with
 * workflow tags (#todo, #claude) and hide which project the day went to.
 */
export function summarizeNote(text: string): DayTag[] {
    const found = new Map<string, DayTag>();
    const stack: Frame[] = [];
    let fence: string | null = null;

    text.split(/\r?\n/).forEach((raw, line) => {
        const marker = raw.match(FENCE)?.[1];
        const inFence = fence !== null;
        if (marker) {
            if (fence === null) fence = marker;
            else if (marker[0] === fence[0] && marker.length >= fence.length) fence = null;
        }

        if (!inFence && HEADING.test(raw)) {
            stack.length = 0;
            return;
        }

        const bullet = inFence ? null : raw.match(BULLET);
        if (!bullet) {
            // Indented prose and code continue the bullet above them.
            const top = stack[stack.length - 1];
            if (top?.key && /^\s+\S/.test(raw)) found.get(top.key).size += contentLength(raw);
            return;
        }

        const indent = bullet[1].replace(/\t/g, '    ').length;
        const body = bullet[2];
        while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
        const parent = stack[stack.length - 1];

        if (parent?.key) {
            const entry = found.get(parent.key);
            entry.size += contentLength(body);
            stack.push({ indent, key: parent.key, into: addBullet(parent.into, line, body) });
            return;
        }

        const tag = firstTag(body);
        if (!tag) {
            stack.push({ indent, key: null, into: [] });
            return;
        }
        const key = tag.toLowerCase();
        if (!found.has(key)) found.set(key, { tag, size: 0, bullets: [] });
        const entry = found.get(key);
        entry.size += contentLength(body);
        stack.push({ indent, key, into: addBullet(entry.bullets, line, body) });
    });

    // Array sort is stable, so equal sizes keep the note's order.
    return [...found.values()].sort((a, b) => b.size - a.size);
}

/**
 * Ranks tags by the number of days they appear on, most first; the amount written breaks ties.
 * One-day tags are dropped when any tag lasted longer, so they don't pad out the ranking.
 */
export function rankByDays(days: DayTag[][]): { tag: string; days: number }[] {
    const found = new Map<string, { tag: string; days: number; size: number }>();
    for (const tags of days) {
        for (const { tag, size } of tags) {
            const key = tag.toLowerCase();
            const entry = found.get(key) ?? { tag, days: 0, size: 0 };
            entry.days++;
            entry.size += size;
            found.set(key, entry);
        }
    }
    const ranked = [...found.values()].sort((a, b) => b.days - a.days || b.size - a.size);
    return (ranked[0]?.days > 1 ? ranked.filter(t => t.days > 1) : ranked).map(({ tag, days }) => ({ tag, days }));
}

/** Fills the placeholders Obsidian's core templates support, using the note's own date. */
export function fillTemplate(
    template: string,
    title: string,
    formatDate: (format: string) => string,
    formatTime: (format: string) => string,
): string {
    return template.replace(/{{\s*(date|time|title)\s*(?::([^}]*))?}}/gi, (_, name, format) => {
        const kind = name.toLowerCase();
        if (kind === 'title') return title;
        return kind === 'date' ? formatDate(format?.trim() || 'YYYY-MM-DD') : formatTime(format?.trim() || 'HH:mm');
    });
}
