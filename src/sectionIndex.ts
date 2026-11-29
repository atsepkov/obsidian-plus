/**
 * Headings as searchable entries: "a heading is just a big bullet".
 *
 * Long-form writing (replies, letters, scripts) goes under `###`/`####` headings, which
 * Dataview's list index never sees. This module turns each heading into an entry shaped
 * like a tagged bullet: the heading is the root line and the text under it, up to the
 * next heading of any level, is its children. Subsections are entries of their own,
 * carrying their parent headings as a trail.
 *
 * Filing works the same as for bullets:
 * - a tag on the heading (`#### #reply Rejection`) files it under that tag;
 * - a bullet linking to it (`[[#Rejection]]`) files it under that bullet (the finder
 *   handles this side, through linked text and de-duplication);
 * - anything else is unfiled, still searchable vault-wide, ranked below filed content.
 *
 * Sections whose body is a list of tagged bullets (`## Notes & Tasks`) are skipped: those
 * bullets are entries already. So are sections with nothing left once callouts and code
 * fences are removed (`## Agenda`).
 *
 * `extractSections` is pure and covered by sectionIndex.check.ts; the index class only
 * touches Obsidian through the `app` it is handed, with type-only imports.
 */
import type { App, TFile } from 'obsidian';

/** Longest body kept per section, for matching and copying. */
export const MAX_SECTION_CHARS = 6000;

export interface SectionRecord {
    /** 0-based line of the heading */
    line: number;
    level: number;
    /** heading text without the `#` markers */
    heading: string;
    /** tags written on the heading itself, as `#tag` */
    tags: string[];
    /** parent headings, outermost first */
    trail: string[];
    /** heading followed by trimmed body lines; matches `depths` and `lineNumbers` */
    lines: string[];
    depths: number[];
    lineNumbers: number[];
    /** body as written, without the heading, for copying */
    body: string;
}

const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const FENCE = /^\s*(```|~~~)/;
const LIST_ITEM = /^(\s*)(?:[-*+]|\d+[.)])\s+(?:\[.\]\s+)?(.*)$/;
const TAG = /(?:^|\s)(#[\p{L}\p{N}_/-]*[\p{L}_/-][\p{L}\p{N}_/-]*)/gu;

export function extractTags(text: string): string[] {
    const out: string[] = [];
    TAG.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = TAG.exec(text)) !== null) out.push(m[1]);
    return out;
}

function indentWidth(ws: string): number {
    return ws.replace(/\t/g, '    ').length;
}

/** Splits a note into heading sections (see the module comment for what is kept). */
export function extractSections(lines: readonly string[]): SectionRecord[] {
    const out: SectionRecord[] = [];
    let start = 0;
    // Skip frontmatter.
    if (lines[0]?.trim() === '---') {
        const end = lines.findIndex((l, i) => i > 0 && l.trim() === '---');
        if (end > 0) start = end + 1;
    }

    // Locate headings outside code fences.
    const headings: Array<{ line: number; level: number; text: string }> = [];
    let inFence = false;
    for (let i = start; i < lines.length; i++) {
        if (FENCE.test(lines[i])) { inFence = !inFence; continue; }
        if (inFence) continue;
        const m = lines[i].match(HEADING);
        if (m && m[2]) headings.push({ line: i, level: m[1].length, text: m[2].trim() });
    }

    const stack: Array<{ level: number; text: string }> = [];
    for (let h = 0; h < headings.length; h++) {
        const { line, level, text } = headings[h];
        while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
        const trail = stack.map(s => s.text);
        stack.push({ level, text });

        const end = h + 1 < headings.length ? headings[h + 1].line : lines.length;
        const record = buildSection(lines, line, end, level, text, trail);
        if (record) out.push(record);
    }
    return out;
}

function buildSection(
    lines: readonly string[],
    headingLine: number,
    end: number,
    level: number,
    heading: string,
    trail: string[]
): SectionRecord | null {
    const kept: string[] = [heading];
    const depths: number[] = [0];
    const lineNumbers: number[] = [headingLine];
    const raw: string[] = [];
    let inFence = false;
    let listBase: number | null = null;
    let taggedRoot = false;

    for (let i = headingLine + 1; i < end; i++) {
        const line = lines[i];
        if (FENCE.test(line)) { inFence = !inFence; continue; }
        // Code and callouts (Tasks/Dataview queries, agenda blocks) are not prose.
        if (inFence || /^\s*>/.test(line)) continue;
        raw.push(line);
        if (!line.trim()) { listBase = null; continue; }

        const item = line.match(LIST_ITEM);
        if (item) {
            const width = indentWidth(item[1]);
            if (listBase === null || width < listBase) listBase = width;
            if (width === 0 && /^#[^\s#]/.test(item[2])) taggedRoot = true;
            kept.push(item[2].trim());
            // Tabs and 4 spaces are one level, as in the editor.
            depths.push(1 + Math.round((width - listBase) / 4));
        } else {
            kept.push(line.trim());
            depths.push(1);
        }
        lineNumbers.push(i);
    }

    if (kept.length === 1) return null;
    // A tagged bullet at the margin makes this a container (`## Notes & Tasks`): those
    // bullets are entries already, and the rest of the section hangs off them.
    if (taggedRoot) return null;

    let body = trimBlank(raw).join('\n');
    if (body.length > MAX_SECTION_CHARS) body = body.slice(0, MAX_SECTION_CHARS);

    return {
        line: headingLine,
        level,
        heading,
        tags: extractTags(heading),
        trail,
        lines: kept,
        depths,
        lineNumbers,
        body,
    };
}

function trimBlank(lines: string[]): string[] {
    let a = 0;
    let b = lines.length;
    while (a < b && !lines[a].trim()) a++;
    while (b > a && !lines[b - 1].trim()) b--;
    return lines.slice(a, b);
}

/** A section shaped like the finder's TaskEntry. */
export interface SectionEntry {
    isSection: true;
    path: string;
    line: number;
    text: string;
    lines: string[];
    lineDepths: number[];
    lineNumbers: number[];
    searchLines: string[];
    childLines: string[];
    tags: string[];
    tagHint: string | null;
    headingTrail: string[];
    sectionBody: string;
    sectionLevel: number;
}

function toEntry(path: string, record: SectionRecord): SectionEntry {
    return {
        isSection: true,
        path,
        line: record.line,
        text: record.heading,
        lines: record.lines,
        lineDepths: record.depths,
        lineNumbers: record.lineNumbers,
        searchLines: record.lines.map(l => l.toLowerCase()),
        childLines: record.lines.slice(1),
        tags: record.tags,
        tagHint: record.tags[0] ?? null,
        headingTrail: record.trail,
        sectionBody: record.body,
        sectionLevel: record.level,
    };
}

/** How many notes may share a section word for word before it counts as template text. */
export const BOILERPLATE_REPEATS = 5;

/**
 * Drops sections repeated verbatim across many notes. A daily-note template's fixed
 * text ("See [[Workflow]] for usage information.") would otherwise match its words in
 * hundreds of notes at once.
 */
export function dropBoilerplate<T extends { lines: string[] }>(entries: T[], repeats = BOILERPLATE_REPEATS): T[] {
    const key = (entry: T) => entry.lines.join('\n');
    const counts = new Map<string, number>();
    for (const entry of entries) counts.set(key(entry), (counts.get(key(entry)) ?? 0) + 1);
    return entries.filter(entry => (counts.get(key(entry)) ?? 0) < repeats);
}

/**
 * Sections of every markdown note, refreshed by mtime.
 *
 * The first `refresh` reads the whole vault through `cachedRead`; later ones only reread
 * notes that changed. `all()` and `forTag()` return arrays that stay identical until a
 * refresh changes something, so callers can cache work keyed on them.
 */
export class SectionIndex {
    private files = new Map<string, { mtime: number; entries: SectionEntry[] }>();
    private running: Promise<boolean> | null = null;
    private flat: SectionEntry[] | null = null;
    private byTag = new Map<string, SectionEntry[]>();

    constructor(private app: App, private exclude: (path: string) => boolean) {}

    get ready(): boolean {
        return this.flat !== null;
    }

    refresh(): Promise<boolean> {
        if (!this.running) {
            this.running = this.scan().finally(() => { this.running = null; });
        }
        return this.running;
    }

    all(): SectionEntry[] {
        if (!this.flat) {
            const entries: SectionEntry[] = [];
            for (const file of this.files.values()) entries.push(...file.entries);
            this.flat = dropBoilerplate(entries);
        }
        return this.flat;
    }

    /** Sections with `tag` (or a nested `tag/child`) on the heading. */
    forTag(tag: string): SectionEntry[] {
        const wanted = tag.toLowerCase();
        let list = this.byTag.get(wanted);
        if (!list) {
            list = this.all().filter(entry => entry.tags.some(t => {
                const lowered = t.toLowerCase();
                return lowered === wanted || lowered.startsWith(`${wanted}/`);
            }));
            this.byTag.set(wanted, list);
        }
        return list;
    }

    private async scan(): Promise<boolean> {
        let changed = false;
        const seen = new Set<string>();
        const files = this.app.vault.getMarkdownFiles() as TFile[];
        const stale: TFile[] = [];

        for (const file of files) {
            seen.add(file.path);
            if (this.exclude(file.path)) {
                if (this.files.delete(file.path)) changed = true;
                continue;
            }
            const cached = this.files.get(file.path);
            if (!cached || cached.mtime !== file.stat.mtime) stale.push(file);
        }
        for (const path of Array.from(this.files.keys())) {
            if (!seen.has(path)) { this.files.delete(path); changed = true; }
        }

        // Read in batches so a cold start does not queue a thousand reads at once.
        const BATCH = 50;
        for (let i = 0; i < stale.length; i += BATCH) {
            await Promise.all(stale.slice(i, i + BATCH).map(async file => {
                try {
                    const content = await this.app.vault.cachedRead(file);
                    const entries = extractSections(content.split(/\r?\n/)).map(r => toEntry(file.path, r));
                    this.files.set(file.path, { mtime: file.stat.mtime, entries });
                    changed = true;
                } catch (error) {
                    console.error('Section index: failed to read', file.path, error);
                }
            }));
        }

        if (changed || !this.flat) {
            this.flat = null;
            this.byTag.clear();
            this.all();
        }
        return changed;
    }
}
