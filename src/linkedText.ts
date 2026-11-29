/**
 * Text behind section and block links, so search can match what a link stands for.
 *
 * A bullet like `[[#Response on Zillow]]` is a pointer; the reply itself lives in the
 * section below. The finder attaches that section's text to the linking line (as
 * `TaskEntry.linkedTexts`) and the matcher counts it at a discount (searchMatch.ts).
 *
 * Only links with an anchor are followed. A link to a whole note already puts the note's
 * name on the line, and pulling an entire note into every bullet that mentions it would
 * make those bullets match almost anything.
 *
 * The parsing and slicing helpers are pure and covered by linkedText.check.ts. The
 * resolver only touches Obsidian through the `app` it is handed, with type-only imports.
 */
import type { App, TFile } from 'obsidian';

/** Longest stretch of linked text kept per link; replies are short, notes can be huge. */
export const MAX_LINKED_CHARS = 4000;

export interface ParsedLink {
    /** note path or name as written, empty for a same-note link (`[[#Heading]]`) */
    path: string;
    /** heading text (last segment of `A#B`) or `^blockid` */
    anchor: string;
}

const WIKILINK = /!?\[\[([^\]|]+?)(?:\|[^\]]*)?\]\]/g;

/** Section and block links on a line. Whole-note links are skipped (see above). */
export function parseAnchoredLinks(line: string): ParsedLink[] {
    const out: ParsedLink[] = [];
    WIKILINK.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = WIKILINK.exec(line)) !== null) {
        const target = m[1].trim();
        const hash = target.indexOf('#');
        if (hash < 0) continue;
        const path = target.slice(0, hash).trim();
        // `[[Note#A#B]]` points at subheading B under A; the innermost one is the target.
        const segments = target.slice(hash + 1).split('#').map(s => s.trim()).filter(Boolean);
        const anchor = segments[segments.length - 1];
        if (anchor) out.push({ path, anchor });
    }
    return out;
}

/** Obsidian matches heading links loosely: case, spacing and most punctuation are ignored. */
export function normalizeHeading(text: string): string {
    return text
        .replace(/[#^|[\]:\\]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();
}

const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;

/** Body of the section under `heading`: up to the next heading of the same or higher level. */
export function sliceHeadingSection(lines: readonly string[], heading: string): string | null {
    const wanted = normalizeHeading(heading);
    let inFence = false;
    for (let i = 0; i < lines.length; i++) {
        if (/^\s*(```|~~~)/.test(lines[i])) inFence = !inFence;
        if (inFence) continue;
        const m = lines[i].match(HEADING);
        if (!m || normalizeHeading(m[2]) !== wanted) continue;

        const level = m[1].length;
        const body: string[] = [m[2]];
        let fence = false;
        for (let j = i + 1; j < lines.length; j++) {
            if (/^\s*(```|~~~)/.test(lines[j])) fence = !fence;
            if (!fence) {
                const next = lines[j].match(HEADING);
                if (next && next[1].length <= level) break;
            }
            body.push(lines[j]);
        }
        return clip(body.join('\n'));
    }
    return null;
}

/**
 * Text of the block carrying `^id`: the list item and everything indented under it, or
 * the paragraph around it.
 */
export function sliceBlock(lines: readonly string[], id: string): string | null {
    const marker = new RegExp(`(?:^|\\s)\\^${id.replace(/^\^/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`);
    const at = lines.findIndex(line => marker.test(line));
    if (at < 0) return null;

    const indentOf = (line: string) => (line.match(/^\s*/)?.[0] ?? '').replace(/\t/g, '    ').length;
    const isListItem = (line: string) => /^\s*(?:[-*+]|\d+[.)])\s/.test(line);

    if (isListItem(lines[at])) {
        const base = indentOf(lines[at]);
        const body = [lines[at]];
        for (let j = at + 1; j < lines.length; j++) {
            if (!lines[j].trim()) break;
            if (indentOf(lines[j]) <= base) break;
            body.push(lines[j]);
        }
        return clip(body.map(l => l.trim()).join('\n'));
    }

    let start = at;
    while (start > 0 && lines[start - 1].trim() && !HEADING.test(lines[start - 1])) start--;
    return clip(lines.slice(start, at + 1).join('\n'));
}

function clip(text: string): string {
    const trimmed = text.trim();
    return trimmed.length > MAX_LINKED_CHARS ? trimmed.slice(0, MAX_LINKED_CHARS) : trimmed;
}

/** Linked text for one line, or null when it has no anchored link that resolves. */
export function resolveLineLinks(
    line: string,
    sourcePath: string,
    readLines: (path: string) => readonly string[] | null,
    resolvePath: (linkPath: string, sourcePath: string) => string | null
): string | null {
    const parts: string[] = [];
    for (const link of parseAnchoredLinks(line)) {
        const target = link.path ? resolvePath(link.path, sourcePath) : sourcePath;
        if (!target) continue;
        const lines = readLines(target);
        if (!lines) continue;
        const text = link.anchor.startsWith('^')
            ? sliceBlock(lines, link.anchor.slice(1))
            : sliceHeadingSection(lines, link.anchor);
        if (text) parts.push(text);
    }
    return parts.length ? parts.join('\n\n') : null;
}

/** The slice of TaskEntry this module reads and writes. */
export interface LinkableEntry {
    path?: string;
    file?: { path: string };
    lines: string[];
    linkedTexts?: (string | null)[];
}

/**
 * Attaches linked text to entries in the background.
 *
 * Notes are read through `cachedRead` and kept for the life of the plugin, keyed by
 * mtime, so a second search session reuses them. Lists are tracked by how far into them
 * the resolver has got, since the finder's caches fill in chunks: calling `attach` again
 * on a list that has grown only processes the new entries.
 */
export class LinkedTextResolver {
    private notes = new Map<string, { mtime: number; lines: string[] }>();
    private processed = new WeakMap<object, number>();
    private running = new WeakMap<object, Promise<boolean>>();

    constructor(private app: App) {}

    /**
     * Resolves links for entries in `list` not seen before. Resolves to true when any
     * entry gained linked text, so the caller knows to refresh its results.
     */
    attach(list: LinkableEntry[]): Promise<boolean> {
        const existing = this.running.get(list);
        if (existing) return existing;
        const start = this.processed.get(list) ?? 0;
        if (start >= list.length) return Promise.resolve(false);

        const end = list.length;
        const job = this.run(list.slice(start, end)).finally(() => {
            this.processed.set(list, end);
            this.running.delete(list);
        });
        this.running.set(list, job);
        return job;
    }

    private async run(list: LinkableEntry[]): Promise<boolean> {
        // Collect the notes the links point at, then read them all before slicing.
        const wanted = new Set<string>();
        const work: Array<{ entry: LinkableEntry; index: number; source: string }> = [];

        for (const entry of list) {
            const source = entry.path ?? entry.file?.path;
            if (!source || !Array.isArray(entry.lines)) continue;
            entry.lines.forEach((line, index) => {
                if (typeof line !== 'string' || !line.includes('[[') || !line.includes('#')) return;
                const links = parseAnchoredLinks(line);
                if (!links.length) return;
                work.push({ entry, index, source });
                for (const link of links) {
                    const target = link.path ? this.resolvePath(link.path, source) : source;
                    if (target) wanted.add(target);
                }
            });
        }
        if (!work.length) return false;

        await Promise.all(Array.from(wanted, path => this.load(path)));

        let changed = false;
        for (const { entry, index, source } of work) {
            const text = resolveLineLinks(
                entry.lines[index],
                source,
                path => this.notes.get(path)?.lines ?? null,
                (linkPath, from) => this.resolvePath(linkPath, from)
            );
            if (!text) continue;
            // A fresh array each time, so callers caching a lowercased copy can tell by
            // identity that it is stale.
            const next = entry.linkedTexts?.length === entry.lines.length
                ? entry.linkedTexts.slice()
                : new Array<string | null>(entry.lines.length).fill(null);
            next[index] = text;
            entry.linkedTexts = next;
            changed = true;
        }
        return changed;
    }

    private resolvePath(linkPath: string, sourcePath: string): string | null {
        return this.app.metadataCache.getFirstLinkpathDest(linkPath, sourcePath)?.path ?? null;
    }

    private async load(path: string): Promise<void> {
        const file = this.app.vault.getAbstractFileByPath(path) as TFile | null;
        if (!file || !('stat' in file)) return;
        const cached = this.notes.get(path);
        if (cached && cached.mtime === file.stat.mtime) return;
        try {
            const content = await this.app.vault.cachedRead(file);
            this.notes.set(path, { mtime: file.stat.mtime, lines: content.split(/\r?\n/) });
        } catch (error) {
            console.error('Linked text: failed to read', path, error);
        }
    }
}
