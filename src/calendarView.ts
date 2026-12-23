// calendarView.ts
//
// Month calendar for the sidebar. Each day carries dots for the tags that got the most
// writing, so a month reads as a record of what the days went to. All reasoning about
// dates and note text lives in calendarModel.ts; this file is Obsidian plumbing and DOM.
// It must stay free of Node and Electron APIs: the calendar exists largely for mobile.

import { App, debounce, FuzzySuggestModal, ItemView, Modal, Notice, Platform, setIcon, TFile, WorkspaceLeaf } from 'obsidian';
import type ObsidianPlus from './main';
import {
    addDays, addMonths, CalendarBullet, DayTag, fillTemplate, MAX_DOTS, monthGrid, monthOf, nearestDay, rankByDays,
    shiftDayByMonths, shorten, splitTags, summarizeNote, tagMatches,
} from './calendarModel';
import { dailyNoteOptions, dailyNotesFolder, isDailyNote } from './recurrenceManager';
import { extractDateToken, formatTargetPath } from './recurrence';

export const CALENDAR_VIEW = 'obsidian-plus-calendar';

/** A pause this long (ms) ends a scroll, so trackpad momentum moves one month, not ten. */
const WHEEL_QUIET_MS = 120;
const SWIPE_MIN_PX = 40;
/** Longer lists stop here and offer the rest, so one busy bullet can't bury the other tags. */
const LIST_LIMIT = 5;

type Mode = 'days' | 'months' | 'years';

function moment(value?: any): any {
    const m = (window as any).moment;
    return value === undefined ? m() : m(value);
}

const todayKey = (): string => moment().format('YYYY-MM-DD');

export class CalendarView extends ItemView {
    private plugin: ObsidianPlus;
    private today = todayKey();
    private selected = this.today;
    private month = monthOf(this.today);
    private mode: Mode = 'days';
    private filter: string | null = null;
    /** Outline choices that differ from the default, for as long as the view is open. */
    private folds = new Map<string, boolean>();
    private fullLists = new Set<string>();

    /** day → its note. Rebuilt lazily after vault changes. */
    private notes: Map<string, TFile> | null = null;
    private summaries = new Map<string, { mtime: number; tags: DayTag[] }>();
    /** Bumped on every render so slow file reads can tell they are out of date. */
    private renderId = 0;

    private headerEl: HTMLElement;
    private filterEl: HTMLElement;
    private gridEl: HTMLElement;
    private dayEl: HTMLElement;

    private refresh = debounce(() => {
        this.notes = null;
        this.render();
    }, 500, true);

    constructor(leaf: WorkspaceLeaf, plugin: ObsidianPlus) {
        super(leaf);
        this.plugin = plugin;
    }

    getViewType() { return CALENDAR_VIEW; }
    getDisplayText() { return 'Tag calendar'; }
    getIcon() { return 'calendar-check'; }

    async onOpen() {
        const root = this.contentEl;
        root.empty();
        root.addClass('op-cal');
        this.headerEl = root.createDiv({ cls: 'op-cal-header' });
        this.filterEl = root.createDiv({ cls: 'op-cal-filter' });
        this.gridEl = root.createDiv({ cls: 'op-cal-body', attr: { tabindex: '0' } });
        this.dayEl = root.createDiv({ cls: 'op-cal-day-detail' });

        this.registerDomEvent(this.gridEl, 'keydown', (ev) => this.onKey(ev));
        this.registerGestures();

        const { vault, metadataCache, workspace } = this.app;
        const touched = (file: any) => {
            if (file instanceof TFile && isDailyNote(this.app, file)) this.refresh();
        };
        this.registerEvent(metadataCache.on('changed', touched));
        this.registerEvent(vault.on('create', touched));
        this.registerEvent(vault.on('delete', touched));
        // The old name may have been the daily note, so any rename counts.
        this.registerEvent(vault.on('rename', () => this.refresh()));
        this.registerEvent(workspace.on('css-change', () => this.refresh()));
        this.registerEvent(workspace.on('file-open', (file) => this.followFile(file)));
        this.registerInterval(window.setInterval(() => this.checkRollover(), 60_000));
        workspace.onLayoutReady(() => {
            this.notes = null;
            this.followFile(workspace.getActiveFile());
            this.render();
        });
    }

    async onClose() {
        this.renderId++;
        this.refresh.cancel();
    }

    /* ─────────────────────────────── state ─────────────────────────────── */

    private followFile(file: TFile | null) {
        if (!file || !isDailyNote(this.app, file)) return;
        const day = extractDateToken(file.basename);
        if (day === this.selected && monthOf(day) === this.month) return;
        this.select(day);
    }

    private checkRollover() {
        const now = todayKey();
        if (now === this.today) return;
        if (this.selected === this.today && this.month === monthOf(this.today)) {
            this.selected = now;
            this.month = monthOf(now);
        }
        this.today = now;
        this.render();
    }

    private select(day: string) {
        this.selected = day;
        this.month = monthOf(day);
        this.mode = 'days';
        this.render();
    }

    /** Steps by whatever the current screen shows: a month, a year, or a page of years. */
    private step(direction: -1 | 1) {
        this.month = addMonths(this.month, direction * (this.mode === 'days' ? 1 : this.mode === 'months' ? 12 : 144));
        this.render();
    }

    private getNotes(): Map<string, TFile> {
        if (this.notes) return this.notes;
        const notes = new Map<string, TFile>();
        for (const file of this.app.vault.getMarkdownFiles()) {
            if (!isDailyNote(this.app, file)) continue;
            const day = extractDateToken(file.basename);
            // "2026-12-21 meeting" also carries a date; the plain note wins.
            if (!notes.has(day) || file.basename === day) notes.set(day, file);
        }
        return (this.notes = notes);
    }

    private noteTags(file: TFile): string[] {
        return (this.app.metadataCache.getFileCache(file)?.tags ?? []).map(t => t.tag);
    }

    private matchesFilter(day: string): boolean {
        const file = this.getNotes().get(day);
        return !!file && this.noteTags(file).some(tag => tagMatches(tag, this.filter));
    }

    private async summary(file: TFile): Promise<DayTag[]> {
        const cached = this.summaries.get(file.path);
        if (cached?.mtime === file.stat.mtime) return cached.tags;
        const mtime = file.stat.mtime;
        const tags = summarizeNote(await this.app.vault.cachedRead(file));
        this.summaries.set(file.path, { mtime, tags });
        return tags;
    }

    private color(tag: string): string {
        return this.plugin.getTagColor(tag) ?? 'var(--text-muted)';
    }

    /* ─────────────────────────────── input ─────────────────────────────── */

    private onKey(ev: KeyboardEvent) {
        if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
        if (ev.key === 'PageUp' || ev.key === 'PageDown') {
            const months = (ev.key === 'PageUp' ? -1 : 1) * (ev.shiftKey ? 12 : 1);
            ev.preventDefault();
            this.select(shiftDayByMonths(this.selected, months));
            return;
        }
        if (this.mode !== 'days') {
            if (ev.key === 'Escape') {
                ev.preventDefault();
                this.mode = 'days';
                this.render();
            }
            return;
        }
        const offset = ({ ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 } as Record<string, number>)[ev.key];
        if (offset) {
            ev.preventDefault();
            this.select(addDays(this.selected, offset));
        } else if (ev.key === 'Enter' && ev.target === this.gridEl) {
            ev.preventDefault();
            void this.openDay(this.selected);
        }
    }

    private registerGestures() {
        let lastWheel = -Infinity;
        this.registerDomEvent(this.gridEl, 'wheel', (ev) => {
            if (ev.ctrlKey || Math.abs(ev.deltaY) <= Math.abs(ev.deltaX)) return;
            ev.preventDefault();
            const fresh = ev.timeStamp - lastWheel > WHEEL_QUIET_MS;
            lastWheel = ev.timeStamp;
            if (fresh) this.step(ev.deltaY > 0 ? 1 : -1);
        }, { passive: false });

        // Vertical only: Obsidian mobile opens and closes the sidebars with horizontal swipes.
        let start: { x: number; y: number } | null = null;
        this.registerDomEvent(this.gridEl, 'touchstart', (ev) => {
            start = ev.touches.length === 1 ? { x: ev.touches[0].clientX, y: ev.touches[0].clientY } : null;
        }, { passive: true });
        this.registerDomEvent(this.gridEl, 'touchmove', (ev) => {
            if (!start) return;
            const dx = ev.touches[0].clientX - start.x;
            const dy = ev.touches[0].clientY - start.y;
            // Claims the gesture, which also stops the lift from counting as a tap on a day.
            if (Math.abs(dy) > 8 && Math.abs(dy) > Math.abs(dx) && ev.cancelable) ev.preventDefault();
        }, { passive: false });
        this.registerDomEvent(this.gridEl, 'touchend', (ev) => {
            if (!start) return;
            const dx = ev.changedTouches[0].clientX - start.x;
            const dy = ev.changedTouches[0].clientY - start.y;
            start = null;
            if (Math.abs(dy) >= SWIPE_MIN_PX && Math.abs(dy) > Math.abs(dx) * 1.5) this.step(dy < 0 ? 1 : -1);
        });
        this.registerDomEvent(this.gridEl, 'touchcancel', () => { start = null; });
    }

    /* ─────────────────────────────── render ─────────────────────────────── */

    private render() {
        if (!this.gridEl) return;
        const id = ++this.renderId;
        const hadFocus = this.gridEl.contains(document.activeElement);
        this.renderHeader();
        this.renderFilter();
        this.gridEl.empty();
        if (this.mode === 'days') this.renderDays(id);
        else if (this.mode === 'months') this.renderMonths(id);
        else this.renderYears(id);
        if (hadFocus) this.gridEl.focus({ preventScroll: true });
        void this.renderDetail(id);
    }

    private iconButton(parent: HTMLElement, icon: string, label: string, onClick: () => void): HTMLButtonElement {
        const button = parent.createEl('button', { cls: 'clickable-icon op-cal-icon', attr: { 'aria-label': label } });
        setIcon(button, icon);
        button.onclick = onClick;
        return button;
    }

    private renderHeader() {
        const el = this.headerEl;
        el.empty();
        const unit = this.mode === 'days' ? 'month' : this.mode === 'months' ? 'year' : 'years';
        this.iconButton(el, 'chevron-left', `Previous ${unit}`, () => this.step(-1));

        const title = el.createEl('button', { cls: 'op-cal-title' });
        const year = this.month.slice(0, 4);
        if (this.mode === 'days') {
            title.createSpan({ text: moment(`${this.month}-01`).format('MMM') });
            title.createSpan({ cls: 'op-cal-title-year', text: ` ${year}` });
            title.setAttribute('aria-label', 'Choose a month');
            title.onclick = () => { this.mode = 'months'; this.render(); };
        } else if (this.mode === 'months') {
            title.createSpan({ cls: 'op-cal-title-year', text: year });
            title.setAttribute('aria-label', 'Choose a year');
            title.onclick = () => { this.mode = 'years'; this.render(); };
        } else {
            const first = this.firstYearShown();
            title.setText(`${first} – ${first + 11}`);
            title.setAttribute('aria-label', 'Back to days');
            title.onclick = () => { this.mode = 'days'; this.render(); };
        }

        this.iconButton(el, 'chevron-right', `Next ${unit}`, () => this.step(1));
        const today = el.createEl('button', { cls: 'op-cal-today', text: 'Today' });
        today.onclick = () => this.select(this.today);
        const filter = this.iconButton(el, 'filter', 'Filter by tag', () => this.pickFilter());
        filter.toggleClass('is-active', !!this.filter);
    }

    private renderFilter() {
        const el = this.filterEl;
        el.empty();
        el.toggle(!!this.filter);
        if (!this.filter) return;
        const days = [...this.getNotes().keys()].filter(day => this.matchesFilter(day));
        const jump = (parent: HTMLElement, icon: string, label: string, direction: -1 | 1) => {
            const target = nearestDay(days, this.selected, direction);
            const button = this.iconButton(parent, icon, label, () => target && this.select(target));
            button.disabled = !target;
        };
        jump(el, 'arrow-left', `Previous day with ${this.filter}`, -1);
        const chip = el.createSpan({ cls: 'op-cal-filter-name' });
        this.pill(chip, this.filter);
        chip.createSpan({ cls: 'op-cal-count', text: `${days.length} ${days.length === 1 ? 'day' : 'days'}` });
        jump(el, 'arrow-right', `Next day with ${this.filter}`, 1);
        this.iconButton(el, 'x', 'Clear filter', () => { this.filter = null; this.render(); });
    }

    private renderDays(id: number) {
        const locale = moment().localeData();
        const weeks = monthGrid(this.month, locale.firstDayOfWeek());
        const notes = this.getNotes();
        const grid = this.gridEl.createDiv({ cls: 'op-cal-grid' });

        grid.createDiv({ cls: 'op-cal-weekday', text: 'W' });
        for (const day of weeks[0]) grid.createDiv({ cls: 'op-cal-weekday', text: moment(day).format('ddd') });

        for (const week of weeks) {
            const start = moment(week[0]);
            const number = grid.createEl('button', {
                cls: 'op-cal-week', text: start.format('w'), attr: { 'aria-label': `Open week ${start.format('w')}`, tabindex: '-1' },
            });
            number.onclick = () => void this.openWeek(week[0]);

            for (const day of week) {
                const file = notes.get(day);
                const cell = grid.createEl('button', {
                    cls: 'op-cal-cell', attr: { 'aria-label': moment(day).format('LL'), tabindex: '-1' },
                });
                cell.toggleClass('is-outside', monthOf(day) !== this.month);
                cell.toggleClass('is-today', day === this.today);
                cell.toggleClass('is-selected', day === this.selected);
                if (this.filter) cell.addClass(this.matchesFilter(day) ? 'is-match' : 'is-filtered-out');
                cell.createSpan({ text: String(Number(day.slice(8))) });
                const dots = cell.createDiv({ cls: 'op-cal-dots' });
                cell.onclick = () => {
                    this.select(day);
                    void this.openDay(day);
                };
                if (file) void this.fillDots(dots, file, id);
            }
        }
    }

    private async fillDots(el: HTMLElement, file: TFile, id: number) {
        try {
            const tags = await this.summary(file);
            if (id !== this.renderId) return;
            for (const { tag } of tags.slice(0, MAX_DOTS)) {
                el.createSpan({ cls: 'op-cal-dot' }).style.backgroundColor = this.color(tag);
            }
        } catch (error) {
            // Usually a note deleted between listing and reading; the next refresh drops it.
            console.warn('[Calendar] could not read', file.path, error);
        }
    }

    private groupNotes(keyOf: (day: string) => string): Map<string, TFile[]> {
        const groups = new Map<string, TFile[]>();
        for (const [day, file] of this.getNotes()) {
            const files = groups.get(keyOf(day));
            if (files) files.push(file);
            else groups.set(keyOf(day), [file]);
        }
        return groups;
    }

    private renderMonths(id: number) {
        const byMonth = this.groupNotes(monthOf);
        const year = this.month.slice(0, 4);
        const grid = this.gridEl.createDiv({ cls: 'op-cal-picker' });
        for (let index = 1; index <= 12; index++) {
            const month = `${year}-${String(index).padStart(2, '0')}`;
            this.pickerButton(grid, moment(`${month}-01`).format('MMM'), {
                id,
                label: moment(`${month}-01`).format('MMMM YYYY'),
                files: byMonth.get(month),
                current: month === monthOf(this.today),
                onClick: () => { this.month = month; this.mode = 'days'; this.render(); },
            });
        }
    }

    /** Dots for the tags that came up on the most days, named in the tooltip. */
    private async fillPickerDots(button: HTMLElement, dots: HTMLElement, label: string, files: TFile[], id: number) {
        const days = await Promise.all(files.map(file => this.summary(file).catch((error): DayTag[] => {
            console.warn('[Calendar] could not read', file.path, error);
            return [];
        })));
        if (id !== this.renderId) return;
        const top = rankByDays(days).slice(0, MAX_DOTS);
        for (const { tag } of top) dots.createSpan({ cls: 'op-cal-dot' }).style.backgroundColor = this.color(tag);
        const names = top.map(t => `${t.tag} ${t.days} ${t.days === 1 ? 'day' : 'days'}`);
        button.setAttribute('aria-label', [label, ...names].join('\n'));
    }

    /** Years come in fixed pages of twelve, so paging back and forth always lines up. */
    private firstYearShown(): number {
        return Math.floor(Number(this.month.slice(0, 4)) / 12) * 12;
    }

    private renderYears(id: number) {
        const byYear = this.groupNotes(day => day.slice(0, 4));
        const grid = this.gridEl.createDiv({ cls: 'op-cal-picker' });
        for (let index = 0; index < 12; index++) {
            const year = String(this.firstYearShown() + index);
            this.pickerButton(grid, year, {
                id,
                label: year,
                files: byYear.get(year),
                current: year === this.today.slice(0, 4),
                onClick: () => { this.month = `${year}${this.month.slice(4)}`; this.mode = 'months'; this.render(); },
            });
        }
    }

    private pickerButton(
        parent: HTMLElement, text: string,
        opts: { id: number; label: string; files?: TFile[]; current: boolean; onClick: () => void },
    ) {
        const button = parent.createEl('button', { cls: 'op-cal-pick', text });
        button.toggleClass('is-empty', !opts.files);
        button.toggleClass('is-today', opts.current);
        button.onclick = opts.onClick;
        const dots = button.createDiv({ cls: 'op-cal-dots' });
        if (opts.files) void this.fillPickerDots(button, dots, opts.label, opts.files, opts.id);
    }

    private async renderDetail(id: number) {
        const day = this.selected;
        const file = this.getNotes().get(day);
        let tags: DayTag[] = [];
        try {
            if (file) tags = await this.summary(file);
        } catch (error) {
            console.warn('[Calendar] could not read', file.path, error);
        }
        if (id !== this.renderId) return;

        const el = this.dayEl;
        const scroll = el.dataset.day === day ? el.scrollTop : 0;
        el.empty();
        el.dataset.day = day;
        el.createDiv({ cls: 'op-cal-day-title', text: moment(day).format('ddd, LL') });
        if (!tags.length) {
            el.createDiv({ cls: 'op-cal-empty', text: file ? 'No tagged bullets' : 'No daily note' });
        }
        for (const entry of tags) {
            this.renderBullets(el.createDiv({ cls: 'op-cal-tag' }), file, entry.bullets, `${day} ${entry.tag}`, 0);
        }
        el.scrollTop = scroll;
    }

    /**
     * A tag drawn with the element Obsidian uses in notes, so the theme, colored-tags and our
     * own tag colors style it without the calendar knowing about any of them.
     */
    private pill(parent: HTMLElement, tag: string) {
        const link = parent.createEl('a', { cls: 'tag', text: tag, attr: { href: tag, 'aria-label': `Filter by ${tag}` } });
        link.onclick = (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            this.filter = tag;
            this.render();
        };
    }

    /** The first level starts unfolded, showing each entry's direct children; deeper ones start folded. */
    private renderBullets(parent: HTMLElement, file: TFile, bullets: CalendarBullet[], key: string, depth: number) {
        const list = parent.createDiv({ cls: 'op-cal-list' });
        // Hiding a single row would cost as much space as showing it.
        const cut = bullets.length > LIST_LIMIT + 1 && !this.fullLists.has(key);
        for (const bullet of cut ? bullets.slice(0, LIST_LIMIT) : bullets) {
            // Keyed by text rather than line, which shifts as the note is edited.
            const id = `${key} > ${bullet.text}`;
            const row = list.createDiv({ cls: 'op-cal-bullet' });
            const open = this.folds.get(id) ?? depth === 0;
            if (bullet.children.length) {
                const label = open ? 'Fold' : `Unfold ${bullet.children.length}`;
                const fold = this.iconButton(row, open ? 'chevron-down' : 'chevron-right', label, () => {
                    this.folds.set(id, !open);
                    void this.renderDetail(this.renderId);
                });
                fold.addClass('op-cal-fold');
                fold.setAttribute('aria-expanded', String(open));
            } else {
                row.createSpan({ cls: 'op-cal-marker', text: '•' });
            }
            const text = row.createDiv({ cls: 'op-cal-text', attr: { role: 'button' } });
            const shown = shorten(bullet.text);
            if (shown !== bullet.text) text.setAttribute('aria-label', bullet.text);
            for (const part of splitTags(shown)) {
                if (part.isTag) this.pill(text, part.text);
                else text.createSpan({ text: part.text });
            }
            text.onclick = () => void this.openFile(file, bullet.line);
            if (open && bullet.children.length) {
                // A lone tag is only a label: the bullets under it are the entries, so they start open too.
                const parts = splitTags(bullet.text);
                const isLabel = depth === 0 && parts.length === 1 && parts[0].isTag;
                this.renderBullets(list, file, bullet.children, id, isLabel ? 0 : depth + 1);
            }
        }
        if (cut) {
            const more = list.createEl('button', { cls: 'op-cal-more', text: `${bullets.length - LIST_LIMIT} more` });
            more.onclick = () => {
                this.fullLists.add(key);
                void this.renderDetail(this.renderId);
            };
        }
    }

    private pickFilter() {
        const counts = new Map<string, { tag: string; days: number }>();
        for (const file of this.getNotes().values()) {
            const seen = new Set<string>();
            for (const tag of this.noteTags(file)) {
                const key = tag.toLowerCase();
                if (seen.has(key)) continue;
                seen.add(key);
                const entry = counts.get(key) ?? { tag, days: 0 };
                entry.days++;
                counts.set(key, entry);
            }
        }
        const tags = [...counts.values()].sort((a, b) => b.days - a.days);
        new TagPicker(this.app, tags, (tag) => { this.filter = tag; this.mode = 'days'; this.render(); }).open();
    }

    /* ─────────────────────────────── notes ─────────────────────────────── */

    private async openFile(file: TFile, line?: number) {
        await this.app.workspace.getLeaf(false).openFile(file, line === undefined ? undefined : { eState: { line } });
        // On a phone the sidebar covers the note, so a jump to a line has to uncover it.
        if (line !== undefined && Platform.isPhone) this.app.workspace.rightSplit?.collapse();
    }

    private async openDay(day: string) {
        const file = this.getNotes().get(day);
        if (file) return this.openFile(file);

        const options = dailyNoteOptions(this.app);
        const date = moment(day);
        const name = date.format(options.format?.trim() || 'YYYY-MM-DD');
        const folder = dailyNotesFolder(this.app);
        this.confirmCreate(folder ? `${folder}/${name}.md` : `${name}.md`, async () => {
            const path = options.template?.trim();
            if (!path) return '';
            const template = this.app.metadataCache.getFirstLinkpathDest(path, '');
            if (!template) throw new Error(`daily note template "${path}" not found`);
            const text = await this.app.vault.cachedRead(template);
            const title = name.slice(name.lastIndexOf('/') + 1);
            return fillTemplate(text, title, f => date.format(f), f => moment().format(f));
        });
    }

    private async openWeek(firstDay: string) {
        const folder = (this.plugin.settings.weeklyNoteFolder ?? '').trim().replace(/^\/+|\/+$/g, '');
        const format = this.plugin.settings.weeklyNoteFormat?.trim() || 'gggg-[W]ww';
        const path = `${formatTargetPath(moment(firstDay), folder ? `${folder}/${format}` : format)}.md`;
        const file = this.app.vault.getAbstractFileByPath(path);
        if (file instanceof TFile) return this.openFile(file);
        this.confirmCreate(path, async () => '');
    }

    private confirmCreate(path: string, content: () => Promise<string>) {
        new ConfirmCreate(this.app, path, async () => {
            try {
                // Sync may have delivered the note while the prompt was open.
                let file = this.app.vault.getAbstractFileByPath(path);
                if (!file) {
                    const text = await content();
                    const folder = path.slice(0, Math.max(0, path.lastIndexOf('/')));
                    if (folder && !this.app.vault.getAbstractFileByPath(folder)) await this.app.vault.createFolder(folder);
                    file = await this.app.vault.create(path, text);
                }
                await this.openFile(file as TFile);
            } catch (error) {
                console.error('[Calendar] could not create', path, error);
                new Notice(`Could not create ${path}: ${error?.message ?? error}`);
            }
        }).open();
    }
}

class ConfirmCreate extends Modal {
    constructor(app: App, private path: string, private onConfirm: () => Promise<void>) {
        super(app);
    }

    onOpen() {
        this.titleEl.setText('Create note?');
        this.contentEl.createEl('p', { text: `${this.path} does not exist yet.` });
        const buttons = this.contentEl.createDiv({ cls: 'modal-button-container' });
        const create = buttons.createEl('button', { cls: 'mod-cta', text: 'Create' });
        create.onclick = () => { this.close(); void this.onConfirm(); };
        buttons.createEl('button', { text: 'Cancel' }).onclick = () => this.close();
        create.focus();
    }

    onClose() { this.contentEl.empty(); }
}

class TagPicker extends FuzzySuggestModal<{ tag: string; days: number }> {
    constructor(app: App, private tags: { tag: string; days: number }[], private onPick: (tag: string) => void) {
        super(app);
        this.setPlaceholder('Show days with tag…');
    }

    getItems() { return this.tags; }
    getItemText(item: { tag: string }) { return item.tag; }
    onChooseItem(item: { tag: string }) { this.onPick(item.tag); }
}
