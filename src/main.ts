import {
        App, Editor, EditorPosition, MarkdownView, MarkdownRenderer, MarkdownPostProcessorContext,
        MarkdownRenderChild,
        Modal, Notice, Plugin, PluginSettingTab, Setting, TFile, WorkspaceLeaf, setIcon, Platform
} from 'obsidian';
import { installScripts } from './scriptInstall';
import bundledScripts from 'bundled-scripts';
import { EditorView, Decoration, DecorationSet, ViewUpdate, ViewPlugin, WidgetType } from "@codemirror/view";
import { TaskManager } from './taskManager';
import { TagQuery } from './tagQuery';
import { normalizeConfigVal } from './utilities';
import { SettingTab } from './settings';
import { ConfigLoader } from './configLoader';
import { EditorState, RangeSetBuilder, StateField, StateEffect, Prec } from "@codemirror/state";
import { TaskTagTrigger, TaskTagModal, TreeOfThoughtOpenOptions, invalidateTaskCache } from './fuzzyFinder';
import { PollingManager } from './pollingManager';
import { ServerManager, type ServerCredentials } from './serverManager';
import { TaskOutlineView, TASK_OUTLINE_VIEW } from './taskOutline';
import { CalendarView, CALENDAR_VIEW } from './calendarView';
import { advanceStatus, normalizeStatusChar, DEFAULT_STATUS_CYCLE, type TaskStatusChar } from "./statusFilters";
import { isDSLConnector } from './connectorFactory';
import { expansionExtension } from './expansionExtension';
import type { ExpansionRule } from './utils/expand';
import DSLConnector from './connectors/dslConnector';
import { DelegateManager } from './delegateManager';
import { buildBoardSpec } from './summaryBlock';
import { boardStateField } from './boardView';
import { isStitchAlias, LEGACY_STITCH_GLYPHS, STITCH_GLYPH, STITCH_TREE_GLYPH } from './blockRef';
import { ContinuationSuggest, prioritizeSuggest } from './continuationSuggest';
import { RecurrenceManager } from './recurrenceManager';
import type { RecurrenceConfig } from './recurrence';

type ResolvedTaskSearchContext = {
        path: string;
        line: number | null;
        blockId: string | null;
        searchText: string;
        taskText: string;
};

const dimLineDecoration = Decoration.line({
  attributes: { class: 'dim-line' },
});

const colonSubjectMark = Decoration.mark({ class: 'op-bullet-colon-subject' });

/**
 * Finds stitch links in raw line text, capturing the block id and the link path.
 * Built from the shared glyph list so legacy notes keep their icon.
 */
const STITCH_LINK_SCAN = new RegExp(
	`\\[\\[([^\\]|#]*?)#\\^([^\\]|]+)\\|\\s*(?:${[STITCH_GLYPH, ...LEGACY_STITCH_GLYPHS].join('|')})\\s*\\]\\]`,
	'g'
);

/**
 * The clickable tree glyph rendered after a stitch link in Live Preview.
 *
 * `ignoreEvent` returns true so the click reaches this handler instead of being taken by
 * the editor, matching how BoardWidget handles its own controls.
 */
class StitchTreeWidget extends WidgetType {
	constructor(
		private plugin: ObsidianPlus,
		private linkpath: string,
		private blockId: string,
		private hostLine: string
	) {
		super();
	}

	eq(other: StitchTreeWidget): boolean {
		return other.linkpath === this.linkpath
			&& other.blockId === this.blockId
			&& other.hostLine === this.hostLine;
	}

	toDOM(): HTMLElement {
		const el = document.createElement('span');
		el.classList.add('op-stitch-tree');
		el.setAttribute('role', 'button');
		el.setAttribute('aria-label', 'Open tree of thought');
		el.title = 'Open tree of thought';
		el.textContent = STITCH_TREE_GLYPH;
		el.addEventListener('mousedown', (ev: MouseEvent) => {
			ev.preventDefault();
			ev.stopPropagation();
			void this.plugin.openTreeOfThoughtForStitch(this.linkpath, this.blockId, this.hostLine);
		});
		return el;
	}

	ignoreEvent(): boolean {
		return true;
	}
}

const BULLET_MARKERS = ['-', '+', '*'] as const;
const BULLET_MARKER_PATTERN = /^(\s*(?:>\s*)*)([-+*])(\s+)/;
type BulletMarker = typeof BULLET_MARKERS[number];

// this effect will fire whenever user updates the plugin config
export const setConfigEffect = StateEffect.define<MyConfigType>();

type FuzzySelectionBehaviorSetting = "insert" | "drilldown" | "hybrid";

function sanitizeForJson(value: unknown, cache = new WeakMap<object, unknown>()): any {
        if (value === null) {
                return null;
        }

        const valueType = typeof value;

        if (valueType === "string" || valueType === "boolean") {
                return value;
        }

        if (valueType === "number") {
                return Number.isFinite(value as number) ? value : undefined;
        }

        if (valueType === "bigint") {
                return value.toString();
        }

        if (valueType === "undefined" || valueType === "symbol" || valueType === "function") {
                return undefined;
        }

        if (value instanceof Date) {
                return value.toJSON();
        }

        if (Array.isArray(value)) {
                if (cache.has(value)) {
                        return cache.get(value);
                }

                const result: any[] = [];
                cache.set(value, result);

                for (const entry of value) {
                        const sanitizedEntry = sanitizeForJson(entry, cache);
                        if (sanitizedEntry !== undefined) {
                                result.push(sanitizedEntry);
                        }
                }

                return result;
        }

        if (value instanceof Map) {
                if (cache.has(value)) {
                        return cache.get(value);
                }

                const result: Record<string, any> = {};
                cache.set(value, result);

                for (const [rawKey, rawValue] of value.entries()) {
                        const key = typeof rawKey === "string" ? rawKey : String(rawKey);
                        const sanitizedEntry = sanitizeForJson(rawValue, cache);
                        if (sanitizedEntry !== undefined) {
                                result[key] = sanitizedEntry;
                        }
                }

                return result;
        }

        if (value instanceof Set) {
                if (cache.has(value)) {
                        return cache.get(value);
                }

                const result: any[] = [];
                cache.set(value, result);

                for (const entry of value.values()) {
                        const sanitizedEntry = sanitizeForJson(entry, cache);
                        if (sanitizedEntry !== undefined) {
                                result.push(sanitizedEntry);
                        }
                }

                return result;
        }

        if (ArrayBuffer.isView(value)) {
                return Array.from((value as ArrayLike<number>));
        }

        if (value instanceof ArrayBuffer) {
                return Array.from(new Uint8Array(value));
        }

        if (valueType === "object") {
                const objectValue = value as Record<string, unknown>;
                if (cache.has(objectValue)) {
                        return cache.get(objectValue);
                }

                const prototype = Object.getPrototypeOf(objectValue);
                if (prototype !== Object.prototype && prototype !== null) {
                        const toJSON = (objectValue as { toJSON?: () => unknown }).toJSON;
                        if (typeof toJSON === "function") {
                                try {
                                        return sanitizeForJson(toJSON.call(objectValue), cache);
                                } catch (error) {
                                        console.error('Failed to sanitize via toJSON()', error, objectValue);
                                }
                        }

                        return undefined;
                }

                const result: Record<string, any> = {};
                cache.set(objectValue, result);

                for (const [key, child] of Object.entries(objectValue)) {
                        const sanitizedChild = sanitizeForJson(child, cache);
                        if (sanitizedChild !== undefined) {
                                result[key] = sanitizedChild;
                        }
                }

                return result;
        }

        return undefined;
}

interface ObsidianPlusSettings {
        tagListFilePath: string;
        tagColors: string[];
        taskTags: string[];
        webTags: { [key: string]: string };
        tagDescriptions: { [key: string]: string };
        subscribe: Record<string,{ connector:TagConnector; interval:number }>;
        statusCycles: Record<string, TaskStatusChar[]>;

        /** tags representing projects (root bullets) */
        projects: string[];
        /** tags that should be scoped to a project */
        projectTags: string[];
        /** board tags (### Boards) -> default option lines (summary-block grammar) */
        boardTags: Record<string, string[]>;
        /** text expansions (### Expansions): regex pattern -> replacement, applied on leaving a bullet */
        expansionRules: ExpansionRule[];
        /** recurring tags (### Recurring Task Tags) that declare a repeat period */
        recurringTags: Record<string, RecurrenceConfig>;
        /** every tag's resolved `config:` block, from whichever section defined it */
        tagConfigs: Record<string, Record<string, any>>;

        aiConnector: string;
        summarizeWithAi: boolean;
        useAI: boolean;

        /** controls how the fuzzy finder behaves when selecting tags/tasks */
        fuzzySelectionBehavior: FuzzySelectionBehaviorSetting;

        // Server sync settings
        serverUrl: string | null;
        serverCredentials: ServerCredentials | null;
        serverSubscriptions: string[];

        /** where the calendar's week numbers open notes, and how those are named (moment format) */
        weeklyNoteFolder: string;
        weeklyNoteFormat: string;
}

const DEFAULT_SETTINGS: ObsidianPlusSettings = {
        tagListFilePath: "TaskTags.md",
        tagColors: [],
        taskTags: [],
        webTags: {},
        tagDescriptions: {},
        subscribe: {},
        statusCycles: {},

        projects: [],
        projectTags: [],
        boardTags: {},
        expansionRules: [],
        recurringTags: {},
        tagConfigs: {},

        aiConnector: null,
        summarizeWithAi: false,
        useAI: false,

        fuzzySelectionBehavior: "insert",

        // Server sync defaults
        serverUrl: null,
        serverCredentials: null,
        serverSubscriptions: [],

        weeklyNoteFolder: "Weekly",
        weeklyNoteFormat: "gggg-[W]ww",
}

// helper function to help generate sticky header text
const chevron = '❯';
function updateStickyHeaderText(rootText: string, parentText: string, parentIndent: int) {
	// if either root or parent includes images/links, remove them
	rootText = rootText.replace(/!\[.*?\]\(.*?\)/g, '').replace(/!\[\[.*?\]\]/g, '');
	parentText = parentText.replace(/!\[.*?\]\(.*?\)/g, '').replace(/!\[\[.*?\]\]/g, '');
	// returns "root text >> parent text", "root > parent" if parent indent is 1, omits parent text if parent indent is 0
	return parentIndent > 1 ?
		`${rootText} **${chevron}${chevron}** ${parentText}` :
		parentIndent > 0 ?
			`${rootText} **${chevron}** ${parentText}` :
			rootText
}

export default class ObsidianPlus extends Plugin {
	settings: ObsidianPlusSettings;
	private stickyHeaderMap: WeakMap<MarkdownView, HTMLElement> = new WeakMap();
	private _suggester: TaskTagTrigger;
	private _continuationSuggester: ContinuationSuggest;
        public configLoader: ConfigLoader;
        public taskManager: TaskManager;
        public tagQuery: TagQuery;
        public dv: any;
        public serverManager: ServerManager;
        public pollingManager: PollingManager;
        public delegateManager: DelegateManager;
        public recurrenceManager: RecurrenceManager;
        public flaggedLines: number[] = [];
        private _processingCheckbox = new Set<string>();
        private tagColorCache: Map<string, { light?: string | null; dark?: string | null }> = new Map();

	async onload() {
		await this.loadSettings();
		app = this.app;

		/* 1 · load stylesheet text (works in mobile & desktop) */
		try {
			const cssPath = this.app.vault.adapter.getResourcePath(
				`${this.manifest.dir}/styles.css`
			);
			const cssText = await (await fetch(cssPath)).text();

			/* 2 · inject once and register for cleanup */
			const styleEl = document.createElement("style");
			styleEl.textContent = cssText;
			document.head.appendChild(styleEl);
			this.register(() => styleEl.remove());
		} catch (e) {
			console.error('obsidian-plus: Failed to load styles.css:', e);
		}

                this.registerEvent(
                        this.app.workspace.on('css-change', () => {
                                this.scheduleTagColorRefresh();
                        })
                );

                this.scheduleTagColorRefresh();

                const pluginManager: any = this.app.plugins;
                if (pluginManager?.on) {
                        this.registerEvent(
                                pluginManager.on('plugin-enabled', (pluginId: string) => {
                                        if (pluginId === 'colored-tags') {
                                                this.scheduleTagColorRefresh();
                                        }
                                })
                        );
                }

		// render outline icon next to block IDs in both editor and preview
		this.registerView(TASK_OUTLINE_VIEW, (leaf) => new TaskOutlineView(leaf, this));
		this.registerView(CALENDAR_VIEW, (leaf) => new CalendarView(leaf, this));
		this.addCommand({
			id: 'open-calendar',
			icon: 'calendar-check',
			name: 'Open calendar',
			callback: () => void this.openCalendar(),
		});
		// Waits for the layout: before that a saved calendar tab isn't listed yet, and
		// adding one would leave two.
		this.app.workspace.onLayoutReady(() => void this.ensureCalendarLeaf());
		this.registerMarkdownPostProcessor((el) => this.addStitchIconsWithin(el));

		// Dynamic boards: render board bullets (### Boards tags) in Reading view.
		this.registerMarkdownPostProcessor((el, ctx) => this.renderBoardsInReadingView(el, ctx));

		// The op-claude scripts ship inside main.js; keep <vault>/.bin in step with this build.
		if (Platform.isDesktopApp) {
			try {
				const adapter = this.app.vault.adapter as any;
				const base = typeof adapter?.getBasePath === 'function' ? adapter.getBasePath() : adapter?.basePath;
				if (base) {
					const written = installScripts(bundledScripts, require('path').join(base, '.bin'));
					if (written.length) console.log(`obsidian-plus: wrote .bin/${written.join(', .bin/')}`);
				}
			} catch (e: any) {
				console.warn('obsidian-plus: could not write the op-claude scripts into .bin', e);
			}
		}

		// Click-to-focus for spawned claude sessions: the #claude bullet carries a
		// [▶ open](obsidian://op-claude-focus?w=c<id>&s=<uuid>&d=<dir>&t=<desc>) link. Clicking it
		// raises the terminal + selects that tmux window; if the window is dead it resumes the
		// transcript (s=uuid, d=dir, t=desc) in a fresh window. Runs via .bin/op-claude-focus. Desktop only.
		this.registerObsidianProtocolHandler('op-claude-focus', (params) => {
			if (Platform.isMobileApp) return;
			const w = String(params?.w ?? '').trim();
			const s = String(params?.s ?? '').trim();
			const d = String(params?.d ?? '').trim();
			const t = String(params?.t ?? '').trim();
			// Accept the new short handle (c<digits>) and the legacy claude-<digits> from older bullets.
			if (!/^(c[0-9]+|claude-[0-9]+)$/.test(w)) {
				new Notice(`op-claude: invalid session id`);
				return;
			}
			// Pass uuid/dir/desc only if well-formed, so a hand-edited link can't inject args.
			const args = [w];
			if (/^[0-9a-fA-F-]{16,}$/.test(s) && d.startsWith('/') && !d.includes('\n')) {
				const desc = t.replace(/[^\w \-.,]/g, '').slice(0, 40);
				args.push(s, d, desc);
			}
			try {
				const { execFile } = require('child_process');
				const adapter = this.app.vault.adapter as any;
				const base = typeof adapter?.getBasePath === 'function' ? adapter.getBasePath() : adapter?.basePath;
				const home = process.env.HOME ?? '';
				const env = { ...process.env, PATH: `${home}/.local/bin:/opt/homebrew/bin:/usr/local/bin:${process.env.PATH ?? ''}` };
				execFile('.bin/op-claude-focus', args, { cwd: base, env }, (err: any) => {
					if (err) new Notice(`op-claude focus failed: ${err.message}`);
				});
			} catch (e: any) {
				new Notice(`op-claude: ${e?.message ?? String(e)}`);
			}
		});
		this.registerEvent(
				this.app.workspace.on('file-open', (file) => {
						// Reading view is covered by the markdown post-processor and Live
						// Preview by the CodeMirror widget, so nothing walks the view DOM here.
						// Generating repeating-task instances is keyed off opening a daily
						// note, so a period only produces a bullet on a day you show up.
						this.recurrenceManager?.scheduleSweep(file);
				})
		);

		// Instantiate ConfigLoader
		this.configLoader = new ConfigLoader(this.app, this);


		// This creates an icon in the left ribbon.
		const ribbonIconEl = this.addRibbonIcon('tags', 'Obsidian Plus Search', (evt: MouseEvent) => {
			// Called when the user clicks the icon.
			new TaskTagModal(this.app, this, null, { allowInsertion: false }).open();
		});
		// Perform additional things with the ribbon
		// ribbonIconEl.addClass('my-plugin-ribbon-class');

		// This adds a status bar item to the bottom of the app. Does not work on mobile apps.
		// const statusBarItemEl = this.addStatusBarItem();
		// statusBarItemEl.setText('Status Bar Text');

		// This adds a simple command that can be triggered anywhere
		// this.addCommand({
		// 	id: 'open-sample-modal-simple',
		// 	name: 'Open sample modal (simple)',
		// 	callback: () => {
		// 		new SampleModal(this.app).open();
		// 	}
		// });
		// // This adds an editor command that can perform some operation on the current editor instance
		// this.addCommand({
		// 	id: 'sample-editor-command',
		// 	name: 'Sample editor command',
		// 	editorCallback: (editor: Editor, view: MarkdownView) => {
		// 		console.log(editor.getSelection());
		// 		editor.replaceSelection('Sample Editor Command');
		// 	}
		// });
		// This adds a complex command that can check whether the current state of the app allows execution of the command
		// this.addCommand({
		// 		id: 'open-sample-modal-complex',
		// 		name: 'Open sample modal (complex)',
		// 		checkCallback: (checking: boolean) => {
		// 				// Conditions to check
		// 				const markdownView = this.app.workspace.getActiveViewOfType(MarkdownView);
		// 				if (markdownView) {
		// 						// If checking is true, we're simply "checking" if the command can be run.
		// 						// If checking is false, then we want to actually perform the operation.
		// 						if (!checking) {
		// 								new SampleModal(this.app).open();
		// 						}

		// 						// This command will only show up in Command Palette when the check function returns true
		// 						return true;
		// 				}
		// 		}
		// });

		// add keyboard shortcuts for opening the modal
		this.addCommand({
				id: 'open-task-tag-fuzzy-finder',
				icon: 'tags',
				name: 'Open FuzzyFinder',
				callback: () => {
						new TaskTagModal(this.app, this, null, { allowInsertion: false }).open();
				}
		});
                this.addCommand({
                                id: 'open-tree-of-thought-under-cursor',
                                icon: 'brain',
                                name: 'Open Tree of Thought',
                                checkCallback: (checking: boolean) => {
                                                const canOpen = this.canOpenTreeOfThoughtUnderCursor();
                                                if (!canOpen) {
                                                                return false;
                                                }
                                                if (!checking) {
                                                                this.openTreeOfThoughtUnderCursor().catch(error => {
                                                                                console.error('Failed to open tree of thought under cursor', error);
                                                                });
                                                }
                                                return true;
                                }
                });

                this.addCommand({
                                id: 'cycle-list-bullet-marker',
                                icon: 'list',
                                name: 'Cycle list bullet marker',
                                editorCheckCallback: (checking: boolean, editor: Editor) => {
                                                const canCycle = this.canCycleBulletMarker(editor);
                                                if (checking) {
                                                                return canCycle;
                                                }
                                                if (canCycle) {
                                                                this.cycleBulletMarker(editor);
                                                }
                                },
                });

		// This adds a settings tab so the user can configure various aspects of the plugin
		this.addSettingTab(new SettingTab(this.app, this));

                // Kick off Dataview-dependent setup without blocking the main load path
                const startDataviewInitialization = () => {
                        void this.initializeDataviewDependentFeatures();
                };

                if (this.app.workspace.layoutReady) {
                        startDataviewInitialization();
                } else {
                        this.app.workspace.onLayoutReady(startDataviewInitialization);
                }
		
		// Listen for changes to tags config file
		this.registerEvent(
			this.app.vault.on("modify", async (file) => {
				if (file instanceof TFile && file.path === this.settings.tagListFilePath && this.configLoader) {
					// A save fires before Dataview has re-indexed the file, so an
					// immediate read can miss a freshly-added tag. Reload through the
					// debounced helper, which retries once the index catches up.
					this.scheduleTaskTagReload('tag file modified');
				}
				// The per-tag task cache is built once and never expires on its own. The
				// continuation suggester outlives any single modal, so without this it would
				// keep offering a stale view of the vault.
				if (file instanceof TFile && file.extension === 'md') {
					invalidateTaskCache();
				}
			})
		);

		// Dataview re-indexes asynchronously after a save, so the "modify" handler
		// above can read a stale index and drop a just-added tag. Reload again once
		// Dataview reports it has re-indexed the tag config file. This closes the
		// race for plain tags, which leave no "incomplete" signal to retry on.
		this.registerEvent(
			(this.app.metadataCache as any).on("dataview:metadata-change", (_type: string, file: any) => {
				if (file instanceof TFile && file.path === this.settings.tagListFilePath && this.configLoader) {
					this.scheduleTaskTagReload('dataview reindex');
				}
			})
		);

                this.registerEvent(
                this.app.workspace.on('editor-change', (editor: Editor) => {
                        this._suggester?.resetPromptGuard();
                        if (!editor) return;
                        this.handleBulletPreference(editor);
                        this.autoConvertTagToTask(editor);
                        this.applyTaskTagEnterBehavior(editor);
                })
                );

                // Register keydown handler for DSL onEnter triggers
                // Use capture phase to intercept before other handlers
                this.registerDomEvent(document, 'keydown', async (evt: KeyboardEvent) => {
                    // Only handle Enter key
                    if (evt.key !== 'Enter') return;
                    
                    // Don't interfere with modified Enter (Shift+Enter, Ctrl+Enter, etc.)
                    if (evt.shiftKey || evt.ctrlKey || evt.altKey || evt.metaKey) return;
                    
                    console.log('[DSL] Enter key pressed (DOM keydown)');
                    
                    // Get the active editor
                    const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
                    if (!activeView || !activeView.editor) {
                        return;
                    }
                    
                    const editor = activeView.editor;
                    const cursor = editor.getCursor();
                    let currentLine = editor.getLine(cursor.line);
                    let lineToProcess = currentLine;
                    let lineNumber = cursor.line;
                    
                    console.log('[DSL] Current line:', currentLine, 'cursor.ch:', cursor.ch, 'line.length:', currentLine.length, 'lineNumber:', lineNumber);
                    
                    // Only handle when user presses Enter at end of the line they are editing.
                    // Do NOT "fall back" to previous line: that causes re-triggers on subsequent lines
                    // and makes error insertion/newline insertion land in the wrong place.
                    if (cursor.ch !== currentLine.length) {
                        console.log('[DSL] Cursor not at end of line, skipping');
                        return;
                    }
                    
                    // Find tags in the line we're processing
                    const tagMatches = lineToProcess.match(/#[^\s#]+/g);
                    if (!tagMatches || tagMatches.length === 0) {
                        console.log('[DSL] No tags found in line:', lineToProcess);
                        return;
                    }
                    
                    console.log('[DSL] Found tags:', tagMatches);
                    console.log('[DSL] Available connectors:', Object.keys(this.settings.webTags));
                    
                    // Check if any tag has DSL onEnter handler
                    let hasDSLHandler = false;
                    let matchedTag: string | null = null;
                    for (const tag of tagMatches) {
                        console.log('[DSL] Checking tag:', tag, 'typeof:', typeof tag, 'length:', tag.length);
                        console.log('[DSL] First char:', tag[0], 'charCode:', tag.charCodeAt(0));
                        
                        // Try both with and without # to see which one works
                        const connectorWithHash = this.settings.webTags[tag];
                        const connectorWithoutHash = tag.startsWith('#') ? this.settings.webTags[tag.substring(1)] : null;
                        
                        console.log('[DSL] Connector with hash:', connectorWithHash ? connectorWithHash.constructor.name : 'null');
                        console.log('[DSL] Connector without hash:', connectorWithoutHash ? connectorWithoutHash.constructor.name : 'null');
                        
                        const connector = connectorWithHash || connectorWithoutHash;
                        
                        if (!connector) {
                            console.log('[DSL] No connector found for tag:', tag);
                            continue;
                        }
                        
                        const isDSL = isDSLConnector(connector);
                        console.log('[DSL] isDSLConnector(', tag, '):', isDSL);
                        
                        if (isDSL) {
                            const hasTrigger = connector.hasTrigger('onEnter');
                            console.log('[DSL] hasTrigger("onEnter") for', tag, ':', hasTrigger);
                            
                            if (hasTrigger) {
                                hasDSLHandler = true;
                                matchedTag = tag;
                                console.log('[DSL] Found DSL handler for tag:', tag);
                                break;
                            }
                        }
                    }
                    
                    if (!hasDSLHandler) {
                        console.log('[DSL] No DSL onEnter handlers found, allowing default behavior');
                        console.log('[DSL] Checked tags:', tagMatches);
                        console.log('[DSL] Available connectors:', Object.keys(this.settings.webTags));
                        return;
                    }
                    
                    console.log('[DSL] Using DSL handler for tag:', matchedTag);
                    
                    // We have a DSL handler - prevent default immediately
                    console.log('[DSL] DSL handler found, preventing default Enter behavior');
                    evt.preventDefault();
                    evt.stopPropagation();
                    
                    // Now process asynchronously with the captured line state
                    const activeFile = this.app.workspace.getActiveFile();
                    if (!activeFile) {
                        console.log('[DSL] No active file, skipping');
                        return;
                    }
                    
                    const handled = await this.handleDSLOnEnter(editor, lineToProcess, lineNumber);
                    
                    if (!handled) {
                        // If DSL didn't handle it, manually insert the newline
                        console.log('[DSL] DSL did not handle, inserting newline manually');
                        const indent = lineToProcess.match(/^(\s*)/)?.[1] || '';
                        const newLine = `${indent}- `;
                        // Insert AFTER the current block (so we don't split the parent line from any appended children, e.g. "* Error: ...")
                        const baseIndent = indent;
                        let insertLine = lineNumber;
                        const totalLines = editor.lineCount();
                        for (let i = lineNumber + 1; i < totalLines; i++) {
                            const l = editor.getLine(i);
                            const lIndent = l.match(/^(\s*)/)?.[1] || '';
                            if (lIndent.length <= baseIndent.length && l.trim() !== '') break;
                            insertLine = i;
                        }
                        const insertPos = { line: insertLine, ch: editor.getLine(insertLine).length };
                        editor.replaceRange('\n' + newLine, insertPos);
                        editor.setCursor({ line: insertLine + 1, ch: newLine.length });
                    }
                }, { capture: true }); // Use capture phase

                // Register CodeMirror extension for DSL onTab triggers
                // Prec.highest ensures this runs before Obsidian's built-in Tab indent handler
                this.registerEditorExtension(Prec.highest(EditorView.domEventHandlers({
                    keydown: (evt: KeyboardEvent, view: EditorView) => {
                        if (evt.key !== 'Tab') return false;
                        console.log('[DSL] Tab key intercepted in CM domEventHandlers');
                        if (evt.shiftKey || evt.ctrlKey || evt.altKey || evt.metaKey) return false;

                        const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
                        if (!activeView || !activeView.editor) {
                            console.log('[DSL] Tab: no active editor');
                            return false;
                        }

                        const editor = activeView.editor;
                        const cursor = editor.getCursor();
                        const currentLine = editor.getLine(cursor.line);
                        console.log('[DSL] Tab: line=', JSON.stringify(currentLine), 'cursor.ch=', cursor.ch, 'len=', currentLine.length);

                        if (cursor.ch !== currentLine.length) {
                            console.log('[DSL] Tab: cursor not at end of line');
                            return false;
                        }

                        const tagMatches = currentLine.match(/#[^\s#]+/g);
                        console.log('[DSL] Tab: tagMatches=', tagMatches);
                        if (!tagMatches || tagMatches.length === 0) return false;

                        console.log('[DSL] Tab: available connectors=', Object.keys(this.settings.webTags));
                        for (const tag of tagMatches) {
                            const connector = this.settings.webTags[tag]
                                || (tag.startsWith('#') ? this.settings.webTags[tag.substring(1)] : null);
                            console.log('[DSL] Tab: tag=', tag, 'connector=', connector ? 'found' : 'null');
                            if (!connector || !isDSLConnector(connector)) continue;
                            const hasTrigger = connector.hasTrigger('onTab');
                            console.log('[DSL] Tab: hasTrigger(onTab)=', hasTrigger);
                            if (!hasTrigger) continue;

                            console.log('[DSL] Tab: MATCHED! Preventing default and firing onTab');
                            evt.preventDefault();

                            const activeFile = this.app.workspace.getActiveFile();
                            if (!activeFile) return true;

                            connector.onTab(currentLine, activeFile, editor);
                            return true;
                        }
                        console.log('[DSL] Tab: no matching onTab handler found');
                        return false;
                    }
                })));

                // Register mousedown handler for checkbox clicks on tagged tasks.
                // Uses CAPTURE PHASE so we fire BEFORE CM6's checkbox widget processes
                // the event. This lets us read the pre-toggle editor state reliably.
                // We stopPropagation to prevent CM6 from toggling — we own the transition.
                this.registerDomEvent(document, 'mousedown', (evt: MouseEvent) => {
                    const target = evt.target as HTMLElement;
                    if (!target?.matches('input.task-list-item-checkbox[type="checkbox"]')) {
                        // Not a checkbox — don't log (too noisy for every mousedown)
                        return;
                    }

                    console.log('[Checkbox] mousedown on checkbox element', {
                        classes: target.className,
                        tagName: target.tagName,
                        parentClasses: target.parentElement?.className
                    });

                    // Skip our own custom Dataview checkboxes (handled separately)
                    if (target.matches('.op-toggle-task')) {
                        console.log('[Checkbox] skipping .op-toggle-task');
                        return;
                    }

                    const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
                    if (!activeView?.editor) {
                        console.log('[Checkbox] no active MarkdownView or editor');
                        return;
                    }
                    const editor = activeView.editor;
                    const activeFile = this.app.workspace.getActiveFile();
                    if (!activeFile) {
                        console.log('[Checkbox] no active file');
                        return;
                    }

                    // Resolve line number via CM (element is still in document during mousedown)
                    const cmView = (editor as any).cm as EditorView;
                    if (!cmView) {
                        console.log('[Checkbox] no CM6 view (Reading View?)');
                        return;
                    }

                    let lineNumber: number;
                    try {
                        const pos = cmView.posAtDOM(target);
                        const docLine = cmView.state.doc.lineAt(pos);
                        lineNumber = docLine.number - 1; // CM 1-based -> 0-based
                    } catch (e) {
                        console.warn('[Checkbox] posAtDOM failed:', e);
                        return;
                    }

                    // Read line BEFORE CM6 toggles (capture phase guarantees this)
                    const lineText = editor.getLine(lineNumber);
                    console.log('[Checkbox] resolved line', { lineNumber, lineText: lineText.substring(0, 80) });

                    // Parse current (old) status
                    const statusMatch = lineText.match(/^\s*[-*+]\s+\[(.)\]/);
                    if (!statusMatch) {
                        console.log('[Checkbox] no status match on line', lineNumber, ':', JSON.stringify(lineText.substring(0, 60)));
                        return;
                    }
                    const oldStatus = statusMatch[1];

                    // Extract tags
                    const tagMatches = lineText.match(/#[^\s#]+/g);
                    if (!tagMatches || tagMatches.length === 0) {
                        console.log('[Checkbox] no tags on line', lineNumber, ':', JSON.stringify(lineText.substring(0, 60)));
                        return;
                    }

                    // Find a connector (DSL or legacy) for any tag on this line
                    let matchedTag: string | null = null;
                    let matchedConnector: any = null;
                    for (const tag of tagMatches) {
                        const connector = this.settings.webTags[tag]
                            || (tag.startsWith('#') ? this.settings.webTags[tag.substring(1)] : null);
                        if (!connector) continue;
                        matchedTag = tag;
                        matchedConnector = connector;
                        break;
                    }

                    if (!matchedConnector) {
                        console.log('[Checkbox] no connector for tags', tagMatches, 'webTags keys:', Object.keys(this.settings.webTags));
                        return;
                    }

                    // Stop the event from reaching CM6's widget handler —
                    // we own the status transition entirely via the cycle.
                    evt.preventDefault();
                    evt.stopPropagation();

                    // Also suppress the subsequent click event so the Tasks plugin's
                    // ViewPlugin.handleClickEvent doesn't double-process the checkbox.
                    // (preventDefault on mousedown does NOT prevent the click event.)
                    target.addEventListener('click', (e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        e.stopImmediatePropagation();
                    }, { once: true, capture: true });

                    // Resolve the proper status cycle for this tag and advance
                    const cycle = this.taskManager
                        ? this.taskManager.resolveStatusCycle(matchedTag, tagMatches)
                        : undefined;
                    const newStatus = advanceStatus(oldStatus, cycle);

                    // Re-entrancy guard
                    const taskKey = `${activeFile.path}:${lineNumber}`;
                    if (this._processingCheckbox.has(taskKey)) {
                        console.log('[Checkbox] already processing, skipping', taskKey);
                        return;
                    }

                    console.log('[Checkbox] triggering for', matchedTag, { oldStatus, newStatus });

                    this.handleCheckboxTrigger(
                        editor, activeFile, lineNumber, lineText,
                        oldStatus, newStatus, matchedTag!, matchedConnector
                    );
                }, { capture: true });

		function expandIfNeeded(evt: MouseEvent) {
			const target = evt.target.closest('.op-expandable-item');
			if (target) {
				const parentId = target.dataset.parentId;
				const childrenList = document.getElementById(parentId);
				if (childrenList) {
					// Collapse all other expandable children
					document.querySelectorAll('.op-expandable-children').forEach(el => {
						if (el !== childrenList) el.style.display = 'none';
					});
					// Toggle current
					childrenList.style.display = 
						childrenList.style.display === 'none' ? 'block' : 'none';
				}
			}
		}

		// If the plugin hooks up any global DOM events (on parts of the app that doesn't belong to this plugin)
		// Using this function will automatically remove the event listener when this plugin is disabled.
                this.registerDomEvent(document, 'click', async (evt: MouseEvent) => {
                        // 1. Handle Dataview clicks first
                        const target = evt.target as HTMLElement;
                        if (target.matches('.op-toggle-task')) {
                                evt.preventDefault();
                                evt.stopPropagation();
                                const taskId = target.id.slice(1);
                                const checkbox = target as HTMLInputElement;

                                if (!this.taskManager) {
                                        console.warn('TaskManager not ready for click event');
                                        new Notice('TaskManager not available');
                                        return;
                                }

                                checkbox.disabled = true;
                                try {
                                        if (evt.shiftKey) {
                                                console.log(`Shift+Click detected for task ID: ${taskId}. Cancelling.`);
                                                await this.taskManager.cancelTask(taskId);
                                                this.applyStatusToCheckbox(checkbox, '-');
                                        } else {
                                                console.log(`Click detected for task ID: ${taskId}. Toggling.`);
                                                const status = await this.taskManager.toggleTask(taskId);
                                                if (status) {
                                                        this.applyStatusToCheckbox(checkbox, status);
                                                }
                                        }
                                } catch (error) {
                                        console.error('Failed to update task status from Dataview checkbox', error);
                                } finally {
                                        checkbox.disabled = false;
                                }
                                return;
                        }
			// tasks expand to show child bullets on click
			expandIfNeeded(evt);

			// 2. Handle code block triple-clicks
			if (evt.detail === 3) {
				const editor = this.app.workspace.activeEditor?.editor;
				if (!editor) return;

				const view = editor.cm;
				const contentRect = view.contentDOM.getBoundingClientRect();
				const x = evt.clientX - contentRect.left + view.scrollDOM.scrollLeft;
				const y = evt.clientY - contentRect.top + view.scrollDOM.scrollTop;
				const pos = view.posAtCoords({ x, y }, false);
				
				if (pos === null) return;

				// Get complete editor text
				const fullText = view.state.doc.toString();
				
				// Handle multi-line code blocks first
				const multiLineSelection = this.selectMultiLineCode(fullText, pos);
				if (multiLineSelection) {
					evt.preventDefault();
					evt.stopPropagation();
					view.dispatch({
						selection: {
							anchor: multiLineSelection.start,
							head: multiLineSelection.end
						}
					});
					return;
				}

				// Handle inline code blocks
				const inlineSelection = this.selectInlineCode(fullText, pos);
				if (inlineSelection) {
					evt.preventDefault();
					evt.stopPropagation();
					view.dispatch({
						selection: {
							anchor: inlineSelection.start,
							head: inlineSelection.end
						}
					});
				}
			}
		});

		// When registering intervals, this function will automatically clear the interval when the plugin is disabled.
		// this.registerInterval(window.setInterval(() => console.log('setInterval'), 5 * 60 * 1000));

		// --- Additions for Sticky Header ---
		this.registerEvent(this.app.workspace.on('active-leaf-change', async (leaf: WorkspaceLeaf | null) => { // Keep async
			const activeView = leaf?.view;

			// Setup and update header for the newly active markdown view
			// This ensures the header element exists if the view was just created/opened
			// and triggers an immediate update based on its current scroll state.
			if (activeView instanceof MarkdownView) {
				this.setupStickyHeaderForView(activeView); // Ensure header element exists
				await this.updateStickyHeader(activeView); // Update its state immediately
			}
			// NOTE: We no longer hide headers on inactive views here.
			// The scroll handler will manage visibility for each view independently.
		}));

		// Setup for initially visible leaves (covers startup and workspace load)
		this.app.workspace.iterateAllLeaves(leaf => {
			if (leaf.view instanceof MarkdownView) {
				this.setupStickyHeaderForView(leaf.view);
				// Use setTimeout to slightly delay the initial update.
				// This helps ensure CodeMirror and the view are fully initialized,
				// preventing potential errors if updateStickyHeader runs too early.
				setTimeout(() => this.updateStickyHeader(leaf.view), 150); // Increased delay slightly
			}
		});
        // --- End Additions for Sticky Header ---

		// Register the CodeMirror extension
		this.flaggedLines = [];
		const extension = this.highlightFlaggedLinesExtension(() => this.flaggedLines);
		this.registerEditorExtension(extension);
		// Live Preview rendering for board bullets (### Boards tags).
		this.registerEditorExtension(boardStateField(this));
		// Text expansions (### Expansions) applied to a bullet once the cursor leaves it.
		this.registerEditorExtension(expansionExtension(this));

		// re-check flagged lines whenever a file is opened:
		this.registerEvent(
			this.app.workspace.on("file-open", async (file) => {
				if (file instanceof TFile && file.extension === "md") {
					this.updateFlaggedLines(file);
				}
			})
		);

		// this.registerEditorSuggest(new TaskTagTrigger(this.app, this));
	}

	// --- Additions for Sticky Header ---

	/**
	 * Creates and appends the sticky header element if it doesn't exist for the view.
	 */
	private setupStickyHeaderForView(view: MarkdownView): void {
		// if (!view?.editor?.cm?.scrollDOM) return; // Ensure view and CM elements are ready
		if (!view.editor?.cm) return; // Need CodeMirror instance
		// Target the parent of the CodeMirror editor element within the view's container
        const editorParentEl = view.containerEl.querySelector('.cm-editor')?.parentElement;
        if (!editorParentEl) {
            // console.warn('Could not find editor parent element for sticky header in view:', view.file?.path);
            return; // Cannot place header if parent isn't found
        }

        // --- BEGIN CHANGE ---
        // Remove any existing sticky header before potentially adding a new one
        const existingHeader = editorParentEl.querySelector('.obsidian-plus-sticky-header');
        if (existingHeader) {
            existingHeader.remove();
            console.log('Removed existing sticky header for view:', view.file?.path);
        }
        // --- END CHANGE ---

		let headerEl: HTMLElement;
		// The check !this.stickyHeaderMap.has(view) is less critical now for preventing
		// duplicates, but still useful for managing the map and listeners.
		// However, since we always remove/recreate, we might simplify this part.
		// Let's proceed by always creating and adding to the map, ensuring cleanup first.

		// if (!this.stickyHeaderMap.has(view)) { // This check becomes less relevant for DOM duplicates
			headerEl = document.createElement('div'); // Create the new header
			headerEl.className = 'obsidian-plus-sticky-header';
			editorParentEl.prepend(headerEl); // Add the new header
			this.stickyHeaderMap.set(view, headerEl); // Update the map
			console.log('Sticky header created/recreated for view:', view.file?.path);

			// --- Add Scroll Listener ---
			const scrollDOM = view.editor.cm.scrollDOM;
			if (scrollDOM) {
				let scrollTimeout: number | null = null;
				this.registerDomEvent(scrollDOM, 'scroll', (evt) => {
					if (scrollTimeout === null) {
						// Use requestAnimationFrame for debouncing/throttling
						scrollTimeout = window.requestAnimationFrame(() => {
							this.updateStickyHeader(view);
							scrollTimeout = null; // Reset timeout after execution
						});
					}
				});
			} else {
				console.warn('Could not find scrollDOM for view:', view.file?.path);
			}
		// }
		// --- End Scroll Listener ---
	}

    public query(dv: any, identifier: string | string[], options: any): Promise<void | ListItem[]> {
		this.dv = dv;
		if (!this.tagQuery) {
			console.error('TagQuery is not initialized.');
			return;
		}
		return this.tagQuery.query(dv, identifier, options);
	}
	 
	public getSummary(dv: any, identifier: string, options: any): Promise<void | ListItem[]> {
		this.dv = dv;
		if (!this.tagQuery) {
			console.error('TagQuery is not initialized.');
			dv.paragraph('TagQuery component is not ready.');
			return;
		}
		return this.tagQuery.renderQuery(dv, identifier, options);
	}

	/**
	 * Updates the visibility and content of the sticky header based on scroll position.
	 */
	private async updateStickyHeader(view: MarkdownView): Promise<void> {
		const headerEl = this.stickyHeaderMap.get(view);
		// Ensure view, editor, header element, and CodeMirror instance are valid
		if (!view || !view.editor || !headerEl || !view.editor.cm) {
			console.log('Skipping header update: Invalid view, editor, header, or CM instance.');
			return;
		}

		const editor = view.editor;
		const cm = editor.cm;
		// Ensure CodeMirror DOM is ready and has height (prevents errors during initialization/closing)
		if (!cm.dom.clientHeight || !cm.scrollDOM) {
			// console.log('Skipping header update: CM DOM not ready or no height.');
			return;
		}

		try {
			const contentRect = cm.contentDOM.getBoundingClientRect();
			// Get the vertical position at the top of the viewport
			const scrollTop = cm.scrollDOM.scrollTop;
			// Get the line block at that vertical position
			const topLineBlock = cm.lineBlockAtHeight(scrollTop - 60); // FIXME: 30 is a magic number, there is an offset we're not accounting for
			// Get the 0-based line number from the block's start position
			const topLineNumber = cm.state.doc.lineAt(topLineBlock.from).number - 1; // CM lines are 1-based, convert to 0-based
			// console.log('[DEBUG] Top line number:', topLineNumber, y, scrollTop, contentRect);

			if (topLineNumber < 0) { // Safeguard against invalid line numbers
				// console.log('Hiding header: Top line number is negative.');
				headerEl.classList.remove('obsidian-plus-sticky-header--visible');
            	headerEl.empty();
				return;
			}

			const topLineText = editor.getLine(topLineNumber);
			const topIndentMatch = topLineText.match(/^(\s*)/);
			const topIndent = topIndentMatch ? topIndentMatch[0].length : 0;

			let rootParentLineNumber = -1;
			let rootParentText = '';

			let immediateParentLineNumber = -1;
			let immediateParentText = '';
			let immediateParentIndent = 0;

			// If the topmost visible line is indented, find its root parent (indent 0)
			if (topIndent > 0) {
				let parentLineNum = topLineNumber - 1; // Start searching from the line above
				let lastFoundIndent = topIndent;

				while (parentLineNum >= 0) {
					const lineText = editor.getLine(parentLineNum);
					// Check if the line is a list item (starts with spaces then -, *, +, or digit.)
					const listItemMatch = lineText.match(/^(\s*)([-*+]|\d+\.)\s+/);

					if (listItemMatch) {
						const indent = listItemMatch[1].length;
						// Found a potential parent with less indentation
						if (indent < lastFoundIndent) {
							if (!immediateParentText) {
								// Found an immediate parent (indent 1)
								immediateParentLineNumber = parentLineNum;
								immediateParentText = lineText.substring(listItemMatch[0].length).trim();
								immediateParentIndent = indent;
								// console.log(`Found immediate parent at line ${parentLineNum}: ${immediateParentText}`);
							}
							if (indent === 0) {
								// Found the root parent (indent 0)
								rootParentLineNumber = parentLineNum;
								// Extract text after the bullet marker and leading space
								rootParentText = lineText.substring(listItemMatch[0].length).trim();
								// console.log(`Found root parent at line ${parentLineNum}: ${rootParentText}`);
								break; // Root found, stop searching
							}
							lastFoundIndent = indent; // Continue searching upwards for indent 0
						} else if (indent === 0) {
							// Found a root-level item *above* the current hierarchy start, but not a direct parent
							// console.log(`Stopped search at root-level item line ${parentLineNum}`);
							break; // Stop searching upwards
						}
					} else if (lineText.trim() !== '') {
						// If it's not a list item, check its indentation
						const nonListIndentMatch = lineText.match(/^\s*/);
						const nonListIndent = nonListIndentMatch ? nonListIndentMatch[0].length : 0;
						if (nonListIndent === 0) {
							// Hit a non-indented line (like a paragraph) that breaks the list context
							// console.log(`Stopped search at non-indented, non-list item line ${parentLineNum}`);
							break; // Stop searching upwards
						}
						// Otherwise, it might be an indented code block or something else; continue searching past it
					}
					parentLineNum--;
				}
			}
			// else: Topmost line is already root level (indent 0), so header should be hidden.

			// Show header *only* if we found a root parent for an indented top line
			// AND that root parent is scrolled out of view (above the current top line)
			if (rootParentLineNumber !== -1 && rootParentLineNumber < topLineNumber) {
				// console.log(`Rendering header for view ${view.file?.path}: ${rootParentText}`);
				// Avoid re-rendering if content is the same (optional optimization)
				const headerText = updateStickyHeaderText(rootParentText, immediateParentText, immediateParentIndent);
				if (headerEl.dataset.renderedContent !== headerText) {
					headerEl.empty(); // Clear previous content
					await MarkdownRenderer.render(
						this.app,
						headerText, // Render the text *after* the bullet
						headerEl,
						view.file?.path || '', // Source path context
						this // Component context
					);
					headerEl.dataset.renderedContent = rootParentText; // Store rendered content
				}
				if (!headerEl.classList.contains('obsidian-plus-sticky-header--visible')) {
					headerEl.classList.add('obsidian-plus-sticky-header--visible');
				}
			} else {
				// Hide header if top line is root or no suitable parent was found
				// or if the root parent is still visible
				if (headerEl.classList.contains('obsidian-plus-sticky-header--visible')) {
					// console.log(`Hiding header for view ${view.file?.path}`);
					headerEl.classList.remove('obsidian-plus-sticky-header--visible');
					headerEl.empty(); // Clear content when hiding
					delete headerEl.dataset.renderedContent; // Clear stored content
				}
			}
		} catch (error) {
			// Avoid crashing the plugin if an error occurs during update
			console.error("Error updating sticky header:", error);
			// Ensure header is hidden on error
			if (headerEl) { // Check if headerEl exists before manipulating
				headerEl.classList.remove('obsidian-plus-sticky-header--visible');
				headerEl.empty();
				delete headerEl.dataset.renderedContent;
			}
		}
	}

	// --- End Additions for Sticky Header ---

	// Called to mark/color-code lines based on type/error for user's attention
        private buildDecorationSet(state: EditorState): DecorationSet {
                // console.log('STATE', state, this)
                const activeFile = this.app.workspace.getActiveFile();
                // if (activeFile?.path === this.settings.tagListFilePath) {
                //                 return Decoration.none;
                // }

                const configuredTagColorMap = new Map<string, string>();
                for (const tagColor of this.settings.tagColors ?? []) {
                        const normalized = this.normalizeTag(tagColor?.tag);
                        if (!normalized) continue;
                        const colorValue = typeof tagColor?.color === 'string' ? tagColor.color : null;
                        if (colorValue) {
                                configuredTagColorMap.set(normalized.toLowerCase(), colorValue);
                        }
                }

                const lines = state.doc.toString().split("\n");
                const decorations: Range<Decoration>[] = [];
                const taskTagSet = new Set((this.settings.taskTags ?? [])
                        .map((tag) => this.normalizeTag(tag)?.toLowerCase())
                        .filter((tag): tag is string => !!tag));
                const projectTagSet = new Set((this.settings.projectTags ?? [])
                        .map((tag) => this.normalizeTag(tag)?.toLowerCase())
                        .filter((tag): tag is string => !!tag));
                const projectRootSet = new Set((this.settings.projects ?? [])
                        .map((tag) => this.normalizeTag(tag)?.toLowerCase())
                        .filter((tag): tag is string => !!tag));
                const contextStack: { indent: number; inProject: boolean; tag: string | null }[] = [];
                const bulletRegex = /^(\s*)([-*+])\s+/;
                const tagRegex = /#[^\s#]+/g;

                let inCodeFence = false;

                let prevLine = ''
                for (let i = 0; i < lines.length; i++) {
                        const line = lines[i];
                        const cleanLine = line.trim();

                        if (cleanLine.startsWith('```') || cleanLine.startsWith('~~~')) {
                                inCodeFence = !inCodeFence;
                        }

                        const leadingWhitespace = (line.match(/^\s*/) ?? [""])[0];
                        const hasIndentation = leadingWhitespace.length > 0;
                        let indent = leadingWhitespace.replace(/\t/g, "    ").length;
                        const bulletMatch = line.match(bulletRegex);
                        let isBullet = false;
                        if (bulletMatch) {
                                isBullet = true;
                                const indentSource = bulletMatch[1] ?? "";
                                indent = indentSource.replace(/\t/g, "    ").length;
                        }

                        if (cleanLine.length > 0) {
                                if (isBullet) {
                                        while (contextStack.length && indent <= contextStack[contextStack.length - 1].indent) {
                                                contextStack.pop();
                                        }
                                } else {
                                        while (contextStack.length && indent < contextStack[contextStack.length - 1].indent) {
                                                contextStack.pop();
                                        }
                                }
                        }

                        const parentInProject = contextStack.length ? contextStack[contextStack.length - 1].inProject : false;
                        const tagMatches = line.match(tagRegex) ?? [];
                        const tags = Array.from(new Set(tagMatches));
                        const normalizedTags = tags
                                .map((tag) => {
                                        const normalized = this.normalizeTag(tag);
                                        return normalized ? normalized.toLowerCase() : null;
                                })
                                .filter((tag): tag is string => !!tag);
                        const isProjectLine = normalizedTags.some(tag => projectRootSet.has(tag));
                        const lineInProject = isProjectLine || parentInProject;

                        let tagForStack: string | null = null;
                        if (isBullet) {
                                const leadingTag = this.extractLeadingTagForListItem(line, bulletMatch);
                                if (leadingTag) {
                                        const normalizedLeadingTag = leadingTag.toLowerCase();
                                        const resolvedColor = this.resolveTagColor(normalizedLeadingTag, configuredTagColorMap);
                                        if (resolvedColor) {
                                                tagForStack = normalizedLeadingTag;
                                        }
                                }
                        }

                        const lineTagEntries: (string | null)[] = [];
                        for (let level = 0; level < contextStack.length; level++) {
                                const entry = contextStack[level];
                                if (!entry.tag) {
                                        lineTagEntries.push(null);
                                        continue;
                                }
                                const resolved = this.resolveTagColor(entry.tag, configuredTagColorMap);
                                lineTagEntries.push(resolved);
                        }
                        if (hasIndentation || contextStack.length > 0) {
                                const styleParts: string[] = [];
                                for (let level = 0; level < lineTagEntries.length; level++) {
                                        const color = lineTagEntries[level];
                                        if (color) {
                                                styleParts.push(`--op-indent-color-${level + 1}: ${color}`);
                                        }
                                }
                                const cmLine = state.doc.line(i + 1);
                                const decorationConfig: { class: string; attributes?: Record<string, string> } = {
                                        class: 'op-indent-colored-line',
                                };
                                if (styleParts.length) {
                                        decorationConfig.attributes = { style: styleParts.join('; ') };
                                }
                                decorations.push(
                                        Decoration.line(decorationConfig).range(cmLine.from)
                                );
                        }

                        let shouldFlag = false;
                        for (const tag of tags) {
                                const normalizedTag = this.normalizeTag(tag)?.toLowerCase();
                                if (!shouldFlag && normalizedTag && taskTagSet.has(normalizedTag)) {
                                        const trimmed = cleanLine;
                                        const bulletPrefix = trimmed.match(/^[-*+]\s+/);
                                        if (bulletPrefix) {
                                                const rest = trimmed.slice(bulletPrefix[0].length);
                                                const hasCheckbox = /^\[[^\]]\]\s+/.test(rest);
                                                if (!hasCheckbox) {
                                                        const escapedTag = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
                                                        const tagAtStart = new RegExp(`^${escapedTag}(?:$|\s|[.,:;!?])`);
                                                        if (tagAtStart.test(rest)) {
                                                                shouldFlag = true;
                                                        }
                                                }
                                        }
                                }

                                if (!shouldFlag && normalizedTag && projectTagSet.has(normalizedTag) && !lineInProject) {
                                        shouldFlag = true;
                                }

                                if (shouldFlag) break;
                        }

                        if (shouldFlag) {
                                const cmLine = state.doc.line(i + 1);
                                decorations.push(
                                        Decoration.line({ class: "cm-flagged-line" }).range(cmLine.from)
                                );
                        }

                        // Tree affordance beside every stitch link. Decoration only, so the
                        // markdown keeps just the link and the icon can change freely.
                        if (!inCodeFence && line.includes('|')) {
                                const cmLine = state.doc.line(i + 1);
                                STITCH_LINK_SCAN.lastIndex = 0;
                                let stitchMatch: RegExpExecArray | null;
                                while ((stitchMatch = STITCH_LINK_SCAN.exec(line)) !== null) {
                                        // Group 1 is the note path, group 2 is the block id.
                                        const linkpath = stitchMatch[1];
                                        const blockId = stitchMatch[2];
                                        const end = cmLine.from + stitchMatch.index + stitchMatch[0].length;
                                        decorations.push(
                                                Decoration.widget({
                                                        widget: new StitchTreeWidget(this, linkpath, blockId, line),
                                                        side: 1
                                                }).range(end)
                                        );
                                }
                        }

                        if (!inCodeFence && bulletMatch && bulletMatch[2] === '-') {
                                const afterBullet = line.slice(bulletMatch[0].length);
                                const cmLine = state.doc.line(i + 1);
                                const baseOffset = cmLine.from + bulletMatch[0].length;

                                const getInlineCodeRanges = (text: string): { start: number; end: number }[] => {
                                        const ranges: { start: number; end: number }[] = [];
                                        let fenceLength = 0;
                                        let rangeStart = -1;

                                        for (let j = 0; j < text.length; j++) {
                                                if (text[j] !== '`') continue;

                                                let k = j;
                                                while (k < text.length && text[k] === '`') k++;
                                                const runLength = k - j;

                                                if (fenceLength === 0) {
                                                        fenceLength = runLength;
                                                        rangeStart = j;
                                                        j = k - 1;
                                                        continue;
                                                }

                                                if (runLength === fenceLength) {
                                                        ranges.push({ start: rangeStart, end: k });
                                                        fenceLength = 0;
                                                        rangeStart = -1;
                                                        j = k - 1;
                                                }
                                        }

                                        return ranges;
                                };

                                const isInRanges = (index: number, ranges: { start: number; end: number }[]): boolean => {
                                        for (const range of ranges) {
                                                if (index >= range.start && index < range.end) return true;
                                        }
                                        return false;
                                };

                                const codeRanges = getInlineCodeRanges(afterBullet);
                                let colonIndex = -1;

                                // A subject colon is followed by whitespace or end-of-line; skip
                                // colons glued to the next char (http://, 8:45AM).
                                for (let j = 0; j < afterBullet.length; j++) {
                                        const next = afterBullet[j + 1];
                                        if (!isInRanges(j, codeRanges) && afterBullet[j] === ':' && (next === undefined || /\s/.test(next))) {
                                                colonIndex = j;
                                                break;
                                        }
                                }

                                if (colonIndex > 0) {
                                        const subjectPrefix = afterBullet.slice(0, colonIndex);
                                        const subjectCodeRanges = codeRanges
                                                .filter(range => range.start < colonIndex)
                                                .map(range => ({ start: range.start, end: Math.min(range.end, colonIndex) }));
                                        const segments: { start: number; end: number }[] = [];
                                        let segmentStart: number | null = null;

                                        for (let j = 0; j < subjectPrefix.length; j++) {
                                                const ch = subjectPrefix[j];

                                                if (isInRanges(j, subjectCodeRanges)) {
                                                        if (segmentStart !== null) {
                                                                segments.push({ start: segmentStart, end: j });
                                                                segmentStart = null;
                                                        }
                                                        continue;
                                                }

                                                if (ch === '#' && (j === 0 || /\s/.test(subjectPrefix[j - 1] ?? ''))) {
                                                        if (segmentStart !== null) {
                                                                segments.push({ start: segmentStart, end: j });
                                                                segmentStart = null;
                                                        }
                                                        let k = j + 1;
                                                        while (k < subjectPrefix.length && !/\s/.test(subjectPrefix[k])) {
                                                                k++;
                                                        }
                                                        j = k - 1;
                                                        continue;
                                                }

                                                if (/\s/.test(ch)) {
                                                        if (segmentStart !== null) {
                                                                segments.push({ start: segmentStart, end: j });
                                                                segmentStart = null;
                                                        }
                                                        continue;
                                                }

                                                if (segmentStart === null) {
                                                        segmentStart = j;
                                                }
                                        }

                                        if (segmentStart !== null) {
                                                segments.push({ start: segmentStart, end: subjectPrefix.length });
                                        }

                                        if (segments.length > 0) {
                                                const lastIndex = segments.length - 1;
                                                const trailing = subjectPrefix.slice(segments[lastIndex].end);
                                                const extendToColon = trailing.trim().length === 0;
                                                const lastEnd = extendToColon ? colonIndex + 1 : segments[lastIndex].end;
                                                segments[lastIndex] = { start: segments[lastIndex].start, end: lastEnd };

                                                for (const segment of segments) {
                                                        decorations.push(
                                                                colonSubjectMark.range(baseOffset + segment.start, baseOffset + segment.end)
                                                        );
                                                }
                                        }
                                }
                        }

                        if (isBullet) {
                                contextStack.push({ indent, inProject: lineInProject, tag: tagForStack });
                        }

                        // TODO: add duplicate handler logic: if this tag has duplicate handler and is a duplicate, highlight it

                        // highlight errors and responses
                        if (cleanLine.startsWith('+ ')) {
				// - = outgoing request, + = incoming response
				const cmLine = state.doc.line(i + 1);
				decorations.push(
					Decoration.line({ class: "cm-response-line" }).range(cmLine.from)
				);
			} else if (cleanLine.startsWith('* ')) {
				const cmLine = state.doc.line(i + 1);
				decorations.push(
					Decoration.line({ class: "cm-error-line" }).range(cmLine.from)
				);
			} else {
				let incrementPrev = true;
				for (const tag in this.settings.webTags) {
					if (prevLine.includes(tag) && this.settings.webTags[tag].config.errorFormat) {
						// let errorRegex = new RegExp(this.settings.webTags[tag].errorFormat);
						// if (errorRegex.test(line)) {
						if (cleanLine.startsWith('- ' + this.settings.webTags[tag].config.errorFormat)) {
							const cmLine = state.doc.line(i + 1);
							decorations.push(
								Decoration.line({ class: "cm-error-line" }).range(cmLine.from)
							);
							incrementPrev = false;
							break;
						}
					}
				}
				if (incrementPrev) {
					prevLine = line;
				}
			}
		}
		// Sorted: inline widgets are pushed per line after that line's line-decorations,
		// so the accumulated ranges are not already in document order.
		return Decoration.set(decorations, true);
	}

	// our convention is to use - for user bullets, + for responses, and * for errors
	// when user types, we want to default to - bullets
	private handleBulletPreference(editor: Editor) {
		const cursor = editor.getCursor();
		const line = editor.getLine(cursor.line);
		const cleanLine = line.trimStart();

		// Check if the line starts with a `+` bullet or `*` bullet
		// Default to '-' bullet if it does
		if (cleanLine === '+ ' || cleanLine === '* ') {
			// Replace `+` with `-`
			const newLine = line.replace(/[+*] /, '- ');
			editor.setLine(cursor.line, newLine);
		}
	}

	private autoConvertTagToTask(editor: Editor) {
		const cursor = editor.getCursor();
		const line = editor.getLine(cursor.line);
		const match = line.match(/^(\s*)-\s(#\S+)\s$/);
		if (!match) return;

		const indent = match[1];
		const tag = match[2];
		if (!(this.settings.taskTags ?? []).includes(tag)) return;

		const newLine = `${indent}- [ ] ${tag} `;
		editor.setLine(cursor.line, newLine);
		editor.setCursor({ line: cursor.line, ch: newLine.length });
	}

	private applyTaskTagEnterBehavior(editor: Editor) {
		const cursor = editor.getCursor();
		if (cursor.line === 0) return;

		const currentLine = editor.getLine(cursor.line);
		const currentMatch = currentLine.match(/^(\s*)- \[ \] ?$/);
		if (!currentMatch) return;

		const previousLine = editor.getLine(cursor.line - 1);
		if (!previousLine) return;

		const prevMatch = previousLine.match(/^(\s*)- \[ \] (#\S+)/);
		if (!prevMatch) return;

		const [, prevIndent, tag] = prevMatch;
		if (!(this.settings.taskTags ?? []).includes(tag)) return;

		const currentIndent = currentMatch[1];
		if (currentIndent !== prevIndent) return;

		const newLine = `${prevIndent}- `;
		editor.setLine(cursor.line, newLine);
		editor.setCursor({ line: cursor.line, ch: newLine.length });
	}

	/**
	 * Handle checkbox trigger from CM mousedown interception.
	 * Constructs a synthetic Task from editor state (no Dataview dependency).
	 * Status advancement is cycle-driven: the mousedown handler computes newStatus
	 * via advanceStatus, and this method writes it + fires the appropriate trigger.
	 */
	private async handleCheckboxTrigger(
		editor: Editor, file: TFile, lineNumber: number, lineText: string,
		oldStatus: string, newStatus: string, tag: string, connector: any
	): Promise<void> {
		const taskKey = `${file.path}:${lineNumber}`;
		this._processingCheckbox.add(taskKey);

		try {
			// Extract task text (everything after the checkbox marker)
			const textAfterCheckbox = lineText.replace(/^\s*[-*+]\s+\[.\]\s+/, '');
			const tagMatches = lineText.match(/#[^\s#]+/g) || [];

			// Build a synthetic Task object from editor state
			const syntheticTask = {
				text: textAfterCheckbox,
				path: file.path,
				line: lineNumber,
				position: {
					start: { line: lineNumber, col: 0 },
					end: { line: lineNumber, col: lineText.length }
				},
				status: oldStatus,
				completed: oldStatus === 'x',
				tags: tagMatches,
				children: [],
				link: { path: file.path },
				outlinks: []
			} as any;

			// Optionally enhance with Dataview if available (non-blocking)
			if (this.taskManager) {
				const dvTask = this.taskManager.findDvTask({
					file, lineNumber, taskText: textAfterCheckbox,
					tag: { name: tag }
				});
				if (dvTask) {
					Object.assign(syntheticTask, dvTask);
				}
			}

			console.log('[Checkbox] handling trigger', { tag, oldStatus, newStatus, taskKey });

			// Determine if this connector has an onTrigger handler (transaction pipeline)
			// Legacy connectors (webhook/http/ai) have no hasTrigger method but always
			// implement onTrigger — they must run the pipeline, like the old modify listener did.
			const hasDslTriggers = typeof connector?.hasTrigger === 'function';
			const hasOnTrigger = hasDslTriggers
				? Boolean(connector.hasTrigger('onTrigger'))
				: typeof connector?.onTrigger === 'function';

			if (newStatus === 'x' && (oldStatus === ' ' || oldStatus === '/') && hasOnTrigger) {
				// Completion with onTrigger: run the transaction pipeline
				// Override the cycle — go through [ ] -> [/] -> onTrigger -> [x]
				const event = { fromStatus: oldStatus, toStatus: newStatus };
				try {
					await this.changeTaskStatus(syntheticTask, '/');
					const response = await connector.onTrigger(syntheticTask, event);

					if (response?.__delegated) {
						return;
					}

					await connector.onSuccess(syntheticTask, response);
					await this.changeTaskStatus(syntheticTask, 'x');

					// Fire onDone via onStatusChange if available
					if (typeof connector.onStatusChange === 'function') {
						await connector.onStatusChange(syntheticTask, '/', 'x');
					}
				} catch (e) {
					console.error('[Checkbox] trigger error:', e);
					await connector.onError(syntheticTask, e);
					await this.changeTaskStatus(syntheticTask, '!');
				}
			} else {
				// Cycle-driven: write the cycle-computed status, then fire appropriate trigger
				await this.changeTaskStatus(syntheticTask, newStatus);

				if (newStatus === ' ') {
					// Reset
					if (typeof connector.onReset === 'function') {
						await connector.onReset(syntheticTask);
					}
				} else if (typeof connector.onStatusChange === 'function') {
					// Fire trigger based on destination status (onDone, onCancelled, etc.)
					await connector.onStatusChange(syntheticTask, oldStatus, newStatus);
				}
			}
		} finally {
			this._processingCheckbox.delete(taskKey);
		}
	}

	/**
	 * Handle DSL onEnter triggers when user presses Enter at end of a tagged line
	 * This is called after default behavior is prevented, with the pre-captured line state
	 */
	private async handleDSLOnEnter(editor: Editor, lineToProcess: string, lineNumber: number): Promise<boolean> {
		console.log('[DSL] handleDSLOnEnter called with line:', lineToProcess, 'lineNumber:', lineNumber);
		
		// Find tags in the line we're processing
		const tagMatches = lineToProcess.match(/#[^\s#]+/g);
		if (!tagMatches || tagMatches.length === 0) {
			console.log('[DSL] No tags found in line:', lineToProcess);
			return false;
		}
		
		console.log('[DSL] Found tags:', tagMatches);
		console.log('[DSL] Available connectors:', Object.keys(this.settings.webTags));
		
		// Check each tag for DSL onEnter handlers
		for (const tag of tagMatches) {
			const connector = this.settings.webTags[tag];
			console.log('[DSL] Checking tag:', tag, 'connector:', connector ? connector.constructor.name : 'none');
			
			if (isDSLConnector(connector)) {
				console.log('[DSL] Found DSL connector for', tag, 'hasTrigger(onEnter):', connector.hasTrigger('onEnter'));
				if (connector.hasTrigger('onEnter')) {
					const activeFile = this.app.workspace.getActiveFile();
					if (!activeFile) {
						console.log('[DSL] No active file, skipping');
						continue;
					}
					
					try {
						console.log('[DSL] Calling onEnter for', tag, 'with line:', lineToProcess);
						const result = await connector.onEnter(
							lineToProcess,
							activeFile,
							editor
						);
						
						// IMPORTANT: If a DSL onEnter handler ran, we consider the Enter "handled" regardless of success.
						// On failure, the DSL engine is responsible for appending a user-visible "* Error (...)" bullet.
						// We must NOT fall back to inserting a new "- " line, otherwise we create stray bullets and odd cursor jumps.
						if (result) {
							if (result.success) {
								console.log('[DSL] onEnter triggered for', tag);
							} else {
								console.log('[DSL] onEnter executed but returned unsuccessful result for', tag, result);
							}
							return true;
						}
						
						console.log('[DSL] onEnter returned null/undefined result for', tag, result);
					} catch (error) {
						console.error(`[DSL] onEnter failed for ${tag}:`, error);
					}
				}
			}
		}
		
		return false;
	}

        private highlightFlaggedLinesExtension(getFlaggedLines: () => number[]) {
                const self = this;

                // We'll define a StateField that decorates lines
                return StateField.define<ReturnType<typeof Decoration.set>>({
			// Called once when the editor state is created
			create(state: EditorState) {
				return self.buildDecorationSet(state, getFlaggedLines());
			},
	
			// Called whenever the document changes
			update(deco, transaction) {
				// If doc changed or something else triggers a re-check,
				// we can rebuild the decorations
				if (transaction.docChanged) {
					return self.buildDecorationSet(transaction.state, getFlaggedLines());
				}

				// also check if we got new config effect
				for (let effect of transaction.effects) {
					if (effect.is(setConfigEffect)) {
						return self.buildDecorationSet(transaction.state, getFlaggedLines());
					}
				}

				return deco;
			},
	
			// Let CodeMirror know these are decorations
			provide: (field) => EditorView.decorations.from(field),
		});
	}

	// dispatches update effect post-config change
	private async updateFlaggedLines(file: TFile) {
		// Now to force the extension to re-check decorations, 
		// we can dispatch a doc change or a minimal transaction
		// that triggers the `update()` method.
		const leaf = this.app.workspace.getActiveViewOfType(MarkdownView); 
		const cm = leaf?.editor?.cm; 
		// If using Obsidian 1.0 new API, you might need a different approach:
		// The idea: you want to reconfigure or do a no-op transaction to trigger the "update" method
		if (cm) {
		  // Force a reconfiguration or a no-op
		  cm.dispatch({
			effects: setConfigEffect.of(this.settings),
		  });
		}
	}

	/**
	 * Hangs a tree affordance off every rendered stitch link, in Reading view and in the
	 * Live Preview DOM at file-open time.
	 *
	 * The glyph is never written to the note: the markdown stays `[[date#^id|‹]]` and this
	 * adds the `⦿` beside it purely as decoration.
	 */
	public addStitchIconsWithin(container: HTMLElement): void {
		const links = container.querySelectorAll('a.internal-link');
		links.forEach((link: Element) => {
			const anchor = link as HTMLAnchorElement;
			if (!isStitchAlias(anchor.textContent)) return;
			if (anchor.dataset.opStitchBound === 'true') return;
			// Live Preview is served by the CodeMirror widget instead. Injecting into the
			// editor's own DOM here would double the icon and put a node inside a tree
			// CodeMirror owns, which is what made the glyph feel stuck and uneditable.
			if (anchor.closest('.cm-editor')) return;

			const href = anchor.getAttribute('data-href') ?? anchor.getAttribute('href') ?? '';
			const blockId = href.includes('#^') ? href.slice(href.indexOf('#^') + 2).trim() : '';
			if (!blockId) return;

			anchor.dataset.opStitchBound = 'true';

			const icon = document.createElement('span');
			icon.classList.add('op-stitch-tree');
			icon.setAttribute('role', 'button');
			icon.setAttribute('aria-label', 'Open tree of thought');
			icon.title = 'Open tree of thought';
			icon.textContent = STITCH_TREE_GLYPH;
			const [linkpath] = href.split('#^');
			const host = anchor.closest('li') ?? anchor.parentElement;
			const tagSource = host?.textContent ?? '';

			icon.addEventListener('click', (ev: MouseEvent) => {
				ev.preventDefault();
				ev.stopPropagation();
				void this.openTreeOfThoughtForStitch(linkpath, blockId, tagSource);
			});

			anchor.insertAdjacentElement('afterend', icon);
		});
	}

	/**
	 * Opens the tree rooted at whatever a stitch link points to.
	 *
	 * `matchesTaskHint` resolves on path plus blockId alone, so the link supplies
	 * everything except the tag, which is read off the bullet the link sits on. Shared by
	 * the Live Preview widget and the Reading view icon.
	 */
	public async openTreeOfThoughtForStitch(
		linkpath: string,
		blockId: string,
		tagSource: string
	): Promise<void> {
		if (!blockId) return;

		const sourcePath = this.app.workspace.getActiveFile()?.path ?? '';
		const target = this.app.metadataCache.getFirstLinkpathDest(linkpath, sourcePath);
		if (!target) {
			console.warn('[Stitch] could not resolve link target', linkpath);
			return;
		}

		const tag = tagSource.match(/#[A-Za-z0-9_/-]+/)?.[0]?.trim() ?? '';
		if (!tag) {
			console.warn('[Stitch] no tag beside the link; cannot root the tree');
			return;
		}

		new TaskTagModal(this.app, this, null, {
			allowInsertion: false,
			initialThought: {
				tag,
				taskHint: { path: target.path, blockId, line: null, text: null },
				search: null
			}
		}).open();
	}

        private canOpenTreeOfThoughtUnderCursor(): boolean {
                const view = this.app.workspace.getActiveViewOfType(MarkdownView);
                if (!view || !view.file) {
                        return false;
                }

                const editor = view.editor;
                const cursor = editor.getCursor();
                if (!cursor) {
                        return false;
                }

                const tagDetails = this.resolveInnermostTagUnderCursor(editor, cursor);
                return !!tagDetails;
        }

        private async openTreeOfThoughtUnderCursor(): Promise<void> {
                const context = await this.buildTreeOfThoughtContext();
                if (!context) {
                        return;
                }

                new TaskTagModal(this.app, this, null, {
                        allowInsertion: false,
                        initialThought: context
                }).open();
        }

        private async buildTreeOfThoughtContext(): Promise<TreeOfThoughtOpenOptions | null> {
                const view = this.app.workspace.getActiveViewOfType(MarkdownView);
                if (!view) {
                        return null;
                }

                const file = view.file;
                if (!file) {
                        return null;
                }

                const editor = view.editor;
                const cursor = editor.getCursor();
                if (!cursor) {
                        return null;
                }

                const tagDetails = this.resolveInnermostTagUnderCursor(editor, cursor);
                if (!tagDetails) {
                        return null;
                }

                const resolved = await this.resolveTaskSearchContext(file, editor, tagDetails);
                const searchSource = resolved?.searchText ?? tagDetails.text;
                const search = this.deriveInitialThoughtSearch(searchSource, tagDetails.tag);

                const context: TreeOfThoughtOpenOptions = {
                        tag: tagDetails.tag,
                        taskHint: {
                                path: resolved?.path ?? file.path,
                                line: resolved?.line ?? tagDetails.line,
                                blockId: resolved?.blockId ?? tagDetails.blockId ?? null,
                                text: resolved?.taskText ?? tagDetails.text
                        },
                        search: search ?? null
                };

                return context;
        }

        private resolveInnermostTagUnderCursor(editor: Editor, cursor: EditorPosition): { tag: string; line: number; text: string; blockId: string | null } | null {
                const listPattern = /^\s*[-*+]\s/;
                const totalLines = editor.lineCount();
                if (totalLines === 0) {
                        return null;
                }

                const startLine = Math.max(0, Math.min(cursor.line, totalLines - 1));
                let currentIndent = this.getLineIndentation(editor.getLine(startLine));

                for (let line = startLine; line >= 0; line--) {
                        const rawLine = editor.getLine(line);
                        if (!rawLine) {
                                continue;
                        }

                        const trimmed = rawLine.trim();
                        if (!trimmed) {
                                continue;
                        }

                        const indent = this.getLineIndentation(rawLine);
                        if (indent > currentIndent) {
                                continue;
                        }

                        currentIndent = indent;
                        if (!listPattern.test(rawLine)) {
                                continue;
                        }

                        const tags: string[] = [];
                        const tagPattern = /#[^\s#]+/g;
                        let match: RegExpExecArray | null;
                        while ((match = tagPattern.exec(trimmed)) !== null) {
                                const index = match.index;
                                if (index === 0 || /\s/.test(trimmed[index - 1])) {
                                        tags.push(match[0]);
                                }
                        }

                        if (tags.length === 0) {
                                continue;
                        }

                        const tag = tags[tags.length - 1];
                        const blockMatch = rawLine.match(/\^([A-Za-z0-9-]+)/);

                        return {
                                tag,
                                line,
                                text: trimmed,
                                blockId: blockMatch?.[1] ?? null
                        };
                }

                return null;
        }

        private async resolveTaskSearchContext(file: TFile, editor: Editor, tagDetails: { tag: string; line: number; text: string; blockId: string | null }): Promise<ResolvedTaskSearchContext> {
                const baseText = tagDetails.text ?? '';
                const fallback: ResolvedTaskSearchContext = {
                        path: file.path,
                        line: tagDetails.line,
                        blockId: tagDetails.blockId ?? null,
                        searchText: baseText,
                        taskText: baseText
                };

                const blockLink = this.extractBlockLinkTarget(baseText);
                if (!blockLink || !blockLink.blockId) {
                        return fallback;
                }

                const sourcePath = file.path;
                const targetFile = this.app.metadataCache.getFirstLinkpathDest(blockLink.path ?? sourcePath, sourcePath);
                if (!targetFile) {
                        return fallback;
                }

                const cache = this.app.metadataCache.getFileCache(targetFile);
                const blockInfo = cache?.blocks?.[blockLink.blockId];
                if (!blockInfo) {
                        return fallback;
                }

                let lineText = '';
                if (targetFile.path === file.path) {
                        lineText = editor.getLine(blockInfo.position.start.line) ?? '';
                } else {
                        try {
                                const contents = await this.app.vault.cachedRead(targetFile);
                                const lines = contents.split(/\r?\n/);
                                lineText = lines[blockInfo.position.start.line] ?? '';
                        } catch (error) {
                                console.error('Failed to resolve block reference for tree of thought search', {
                                        error,
                                        targetPath: targetFile.path,
                                        blockId: blockLink.blockId
                                });
                                return fallback;
                        }
                }

                const trimmedLine = lineText.trim();

                return {
                        path: targetFile.path,
                        line: blockInfo.position.start.line,
                        blockId: blockLink.blockId,
                        searchText: trimmedLine || fallback.searchText,
                        taskText: trimmedLine || fallback.taskText
                };
        }

        private extractBlockLinkTarget(line: string): { path: string | null; blockId: string | null } | null {
                const blockLinkMatch = line.match(/\[\[([^\]|#]*?)(?:#\^([^\]|]+))?(?:\|[^\]]*)?\]\]/);
                if (!blockLinkMatch) {
                        return null;
                }

                const linkPath = blockLinkMatch[1] ?? '';
                const blockId = blockLinkMatch[2] ?? null;
                if (!blockId) {
                        return null;
                }

                return {
                        path: linkPath || null,
                        blockId
                };
        }

        private deriveInitialThoughtSearch(rawLine: string | undefined, tag: string): string | null {
                if (!rawLine) {
                        return null;
                }

                const withoutBlock = rawLine.replace(/\s*\^[A-Za-z0-9-]+$/, "");
                const withoutBullet = withoutBlock.replace(/^[-*+]\s*(\[[^\]]*\]\s*)?/, "");
                const normalized = withoutBullet.trim();
                if (!normalized) {
                        return null;
                }

                const normalizedTag = (tag ?? "").trim();
                if (!normalizedTag) {
                        return normalized || null;
                }

                const tokens = normalized.split(/\s+/);
                const lowerTag = normalizedTag.toLowerCase();
                const filtered = tokens.filter(token => token.toLowerCase() !== lowerTag);
                const result = filtered.join(" ").trim();
                return result || null;
        }

        private getLineIndentation(line: string | undefined): number {
                if (!line) {
                        return 0;
                }
                const match = line.match(/^\s*/);
                return match ? match[0].length : 0;
        }

        private selectMultiLineCode(fullText: string, clickPos: number) {
                // Find previous ```
                let start = clickPos;
                while (start >= 0 && fullText.slice(start, start + 3) !== '```') {
                  start--;
		}
		if (start < 0) return null;
	  
		// Find next ``` after start
		let end = start + 3;
		const endLimit = Math.min(clickPos + 10000, fullText.length); // Search max 10k chars ahead
		while (end < endLimit && fullText.slice(end, end + 3) !== '```') {
		  end++;
		}
		if (end >= fullText.length) return null;
	  
		// Adjust to exclude delimiters
		return {
		  start: start + 3,
		  end: end
		};
	}
	  
	private selectInlineCode(fullText: string, clickPos: number) {
		// Find opening `
		let start = clickPos;
		while (start >= 0 && fullText[start] !== '`') {
		  start--;
		}
		if (start < 0 || fullText[start] !== '`') return null;
	  
		// Find closing `
		let end = clickPos;
		while (end < fullText.length && fullText[end] !== '`') {
		  end++;
		}
		if (end >= fullText.length || fullText[end] !== '`') return null;
	  
		// Adjust to exclude backticks
		return {
		  start: start + 1,
		  end: end
		};
	}

	onunload() {
		console.log('Unloading Obsidian Plus');
		this.delegateManager?.stop();
		this.recurrenceManager?.stop();
		// Optional: Explicitly remove header from the last active view
		const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
		if (activeView) {
			const headerEl = this.stickyHeaderMap.get(activeView);
			headerEl?.remove();
			this.stickyHeaderMap.delete(activeView);
		}
		// Other cleanup (like removing global listeners if any were added manually)
		// Note: Listeners added with this.registerEvent and this.registerDomEvent are cleaned up automatically.
		// The ViewPlugin's destroy method will handle its scroll listener removal.
	}

        async loadSettings() {
                // this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
                // this.updateTagStyles();
                // this.updateFlaggedLines(this.app.workspace.getActiveFile());
                // console.log('Settings loaded')

                this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());

                const behavior = this.settings.fuzzySelectionBehavior;
                if (behavior !== "insert" && behavior !== "drilldown" && behavior !== "hybrid") {
                        this.settings.fuzzySelectionBehavior = "insert";
                }

		// Explicitly reset runtime state managed by ConfigLoader
		// This prevents loading potentially invalid data from data.json
		this.settings.webTags = {};
		this.settings.aiConnector = null;
		this.settings.taskTags = []; // Always derived from the config file
		this.settings.tagDescriptions = {};
                this.settings.subscribe = {};
                this.settings.statusCycles = {};
                this.settings.projects = [];
                this.settings.projectTags = [];
                this.settings.recurringTags = {};
                this.settings.tagConfigs = {};

		// Update styles and editor based on loaded persistent settings
		this.updateTagStyles();
                const activeFile = this.app.workspace.getActiveFile();
                if (activeFile) {
                        this.updateFlaggedLines(activeFile);
                }
                console.log('Settings loaded');
        }

        private taskTagReloadTimer: ReturnType<typeof setTimeout> | null = null;

        /**
         * Reload task tags from the config file, debounced so a burst of file and
         * Dataview index events coalesces into one reload. If the load comes back
         * empty or incomplete (Dataview index not caught up), retry once after a
         * short delay. Shared by the vault "modify" and Dataview "metadata-change"
         * listeners, mirroring the initial-load retry so a save survives a stale index.
         */
        private scheduleTaskTagReload(reason: string, delayMs = 300): void {
                if (this.taskTagReloadTimer !== null) {
                        clearTimeout(this.taskTagReloadTimer);
                }
                this.taskTagReloadTimer = setTimeout(async () => {
                        this.taskTagReloadTimer = null;
                        await this.waitForMetadataCache();
                        await this.configLoader.loadTaskTagsFromFile();
                        this.pollingManager?.reload();
                        console.log(`Loaded tags (${reason}):`, this.settings.taskTags);

                        if (!this.settings.taskTags.length || this.configLoader.lastLoadIncomplete) {
                                console.warn(`Tag config empty or incomplete after ${reason}; retrying shortly.`);
                                this.taskTagReloadTimer = setTimeout(async () => {
                                        this.taskTagReloadTimer = null;
                                        await this.waitForMetadataCache();
                                        await this.configLoader.loadTaskTagsFromFile();
                                        this.pollingManager?.reload();
                                        console.log(`Retried loading tags (${reason}):`, this.settings.taskTags);
                                        if (this.configLoader.lastLoadIncomplete) {
                                                new Notice("Obsidian Plus: some tag configs failed to load. Edit the tag config file or reload the plugin to retry.");
                                        }
                                        void this.recurrenceManager?.sweep(this.app.workspace.getActiveFile());
                                }, 1500);
                        }
                }, delayMs);
        }

        private async waitForMetadataCache(timeoutMs = 10000, pollIntervalMs = 250) {
                const start = Date.now();

                while (Date.now() - start < timeoutMs) {
                        const fileCache = this.app.metadataCache?.fileCache;
                        if (fileCache && Object.keys(fileCache).length > 0) {
                                return;
                        }

                        await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
                }
        }

        private async waitForDataviewApi(timeoutMs = 10000, intervalMs = 250) {
                const start = Date.now();

                while (Date.now() - start < timeoutMs) {
                        const dataview = this.app.plugins.plugins["dataview"]?.api;
                        if (dataview) {
                                return dataview;
                        }

                        await new Promise((resolve) => setTimeout(resolve, intervalMs));
                }

                return null;
        }

        private async initializeDataviewDependentFeatures() {
                const dataview = await this.waitForDataviewApi();

                if (!dataview) {
                        console.error("Dataview plugin not found or not ready.");
                        new Notice("Dataview plugin needed for task management.");
                        return;
                }

                if (!this.taskManager) {
                        this.taskManager = new TaskManager(this.app, dataview, this);
                        console.log("TaskManager initialized.");
                }

                if (!this.tagQuery) {
                        this.tagQuery = new TagQuery(this.app, this);
                        console.log("TagQuery initialized.");
                }

                // Ensure vault metadata is ready before querying Dataview; this avoids
                // empty results on cold start (especially mobile) when the cache is
                // still warming up.
                await this.waitForMetadataCache();
                await this.configLoader.loadTaskTagsFromFile();
                console.log("Loaded tags:", this.settings.taskTags);

                // If tags failed to populate on the first attempt — or loaded only
                // partially (tag lines indexed but their config children not yet) —
                // retry once after a short delay. This mirrors the manual
                // disable/enable workaround users have been performing when the app
                // is freshly launched.
                if (!this.settings.taskTags.length || this.configLoader.lastLoadIncomplete) {
                        console.warn("Tag config empty or incomplete after initial load; retrying shortly.");
                        setTimeout(async () => {
                                await this.waitForMetadataCache();
                                await this.configLoader.loadTaskTagsFromFile();
                                this.pollingManager?.reload();
                                console.log("Retried loading tags:", this.settings.taskTags);
                                if (this.configLoader.lastLoadIncomplete) {
                                        new Notice("Obsidian Plus: some tag configs failed to load. Edit the tag config file or reload the plugin to retry.");
                                }
                                // Recurring tag configs only exist after a successful load.
                                void this.recurrenceManager?.sweep(this.app.workspace.getActiveFile());
                        }, 1500);
                }

                if (!this.pollingManager) {
                        this.pollingManager = new PollingManager(this);
                        console.log("PollingManager started.");
                }

                this.pollingManager.reload();

                // Initialize ServerManager for notebook-to-notebook sync
                if (!this.serverManager) {
                        this.serverManager = new ServerManager(this);
                }
                if (this.settings.serverUrl) {
                        this.serverManager.reload();
                        console.log("ServerManager started.");
                }

                // Initialize DelegateManager for vault-based trigger delegation
                if (!this.delegateManager) {
                        this.delegateManager = new DelegateManager(this);
                }
                // Not awaited on purpose (it installs a poll loop), but an unhandled
                // rejection here surfaced as a bare "Uncaught (in promise)" with nothing
                // naming the feature that had silently stopped working.
                void this.delegateManager.start().catch(err => {
                        console.error('[Delegate] start failed; delegation is off for this session', err);
                });

                // Repeating tasks: sweep once at startup for the note already on screen,
                // then on every daily-note open via the file-open handler.
                if (!this.recurrenceManager) {
                        this.recurrenceManager = new RecurrenceManager(this);
                }
                void this.recurrenceManager.sweep(this.app.workspace.getActiveFile());

                if (!this._continuationSuggester) {
                        // Registered before TaskTagTrigger so its `- #tag text` pattern is
                        // offered first. The two never contend: TaskTagTrigger only handles
                        // the `??` and `- ?` macros and always returns null from onTrigger.
                        this._continuationSuggester = new ContinuationSuggest(this.app, this);
                        this.registerEditorSuggest(this._continuationSuggester);
                        // Claim the first slot, or the Tasks plugin's popup shadows ours on
                        // any `- [ ] #tag …` line, which is most tagged bullets here.
                        prioritizeSuggest(this.app, this._continuationSuggester);
                }

                if (!this._suggester) {
                        this._suggester = new TaskTagTrigger(this.app, this);
                        this.registerEditorSuggest(this._suggester);
                }
        }

        async saveSettings() {
                const configuredBehavior = this.settings.fuzzySelectionBehavior;
                const normalizedBehavior: FuzzySelectionBehaviorSetting =
                        configuredBehavior === "insert" || configuredBehavior === "drilldown" || configuredBehavior === "hybrid"
                                ? configuredBehavior
                                : "insert";

                const rawSettings = {
                        ...this.settings,
                        fuzzySelectionBehavior: normalizedBehavior,
                };

                const sanitizedSettings = sanitizeForJson(rawSettings) as Record<string, any>;

                if (!sanitizedSettings) {
                        console.error('Failed to sanitize settings before saving.', rawSettings);
                        return;
                }

		delete sanitizedSettings.webTags;
		delete sanitizedSettings.aiConnector;
		delete sanitizedSettings.taskTags;
		delete sanitizedSettings.projects;
		delete sanitizedSettings.projectTags;
		delete sanitizedSettings.statusCycles;
		delete sanitizedSettings.recurringTags;
		delete sanitizedSettings.tagConfigs;
		delete sanitizedSettings.expansionRules;

		try {
			JSON.stringify(sanitizedSettings);
		} catch (error) {
			console.error('Settings remain non-serializable after sanitization.', error, {
				raw: rawSettings,
				sanitized: sanitizedSettings,
			});
			return;
		}

		try {
			await this.saveData(sanitizedSettings);
			console.log('Settings saved:', sanitizedSettings);
		} catch (error) {
			console.error('Failed to save settings:', error, sanitizedSettings);
		}
        }

        resolveFuzzySelectionBehavior(): "insert" | "drilldown" {
                const configured = this.settings?.fuzzySelectionBehavior ?? "insert";
                if (configured === "hybrid") {
                        return Platform.isMobileApp ? "drilldown" : "insert";
                }
                return configured;
        }

        private canCycleBulletMarker(editor: Editor): boolean {
                const cursor = editor.getCursor();
                if (!cursor) {
                        return false;
                }
                const lineText = editor.getLine(cursor.line) ?? "";
                return BULLET_MARKER_PATTERN.test(lineText);
        }

        private cycleBulletMarker(editor: Editor): void {
                const cursor = editor.getCursor();
                if (!cursor) {
                        return;
                }

                const lineText = editor.getLine(cursor.line) ?? "";
                const bulletMatch = lineText.match(BULLET_MARKER_PATTERN);
                if (!bulletMatch) {
                        return;
                }

                const [, indent, currentMarker] = bulletMatch;
                const marker = currentMarker as BulletMarker;
                const currentIndex = BULLET_MARKERS.indexOf(marker);
                if (currentIndex === -1) {
                        return;
                }

                const nextMarker = BULLET_MARKERS[(currentIndex + 1) % BULLET_MARKERS.length];
                if (nextMarker === marker) {
                        return;
                }

                const markerStart = indent.length;
                const from = { line: cursor.line, ch: markerStart };
                const to = { line: cursor.line, ch: markerStart + marker.length };
                editor.replaceRange(nextMarker, from, to);
        }

        generateTagCSS(): string {
                return this.settings.tagColors.map((tagColor) => {
                        const tag = tagColor.tag.startsWith('#') ? tagColor.tag : `#${tagColor.tag}`;
                        const textColor = tagColor.textColor;
                        const color = tagColor.color;
			return `.tag[href="${tag}"], .colored-tag-${tag.substring(1)}, .cm-tag-${tag.substring(1)} {
				color: ${textColor} !important;
				background: ${color} !important;
			}`;
		}).join('\n');
	}

        updateTagStyles(): void {
                const styleElementId = 'custom-tag-styles';
                let styleElement = document.getElementById(styleElementId) as HTMLStyleElement;

                if (!styleElement) {
                        styleElement = document.createElement('style');
                        styleElement.id = styleElementId;
                        document.head.appendChild(styleElement);
                }

                styleElement.textContent = this.generateTagCSS();
                this.scheduleTagColorRefresh();
        }

        normalizeTag(tag?: string | null): string | null {
                if (!tag) return null;
                const trimmed = tag.trim();
                if (!trimmed.length) return null;
                const withHash = trimmed.startsWith('#') ? trimmed : `#${trimmed}`;
                const singleHash = withHash.replace(/^#+/, '#');
                const cleaned = singleHash.replace(/[)\],.;:!?]+$/u, '').trim();
                if (!cleaned.length || cleaned === '#') return null;
                return cleaned.startsWith('#') ? cleaned : `#${cleaned}`;
        }

        private extractLeadingTagForListItem(line: string, bulletMatch: RegExpMatchArray | null): string | null {
                let remainder = line;
                if (bulletMatch?.[0]) {
                        remainder = remainder.slice(bulletMatch[0].length);
                }

                const trimStart = () => {
                        remainder = remainder.replace(/^\s+/, '');
                };

                trimStart();

                const checkboxMatch = remainder.match(/^\[(?:\s|x|X|-)\]\s*/);
                if (checkboxMatch) {
                        remainder = remainder.slice(checkboxMatch[0].length);
                        trimStart();
                }

                while (true) {
                        const wikiMatch = remainder.match(/^(?:!\[\[[^\]]+\]\]|\[\[[^\]]+\]\])\s*/);
                        if (!wikiMatch) {
                                break;
                        }
                        remainder = remainder.slice(wikiMatch[0].length);
                        trimStart();
                }

                trimStart();

                const tagMatch = remainder.match(/^#([^\s#]+)/);
                if (!tagMatch) {
                        return null;
                }

                return this.normalizeTag(tagMatch[0]);
        }

        private scheduleTagColorRefresh(delays: number[] = [0, 250, 750, 2000]): void {
                if (typeof window === 'undefined') {
                        return;
                }

                const trigger = () => {
                        this.clearTagColorCache();
                        const activeFile = this.app.workspace.getActiveFile();
                        if (activeFile) {
                                this.updateFlaggedLines(activeFile);
                        }
                };

                const run = () => {
                        const handles: number[] = [];
                        for (const delay of delays) {
                                const handle = window.setTimeout(() => {
                                        trigger();
                                }, delay);
                                handles.push(handle);
                        }
                        this.register(() => {
                                for (const handle of handles) {
                                        window.clearTimeout(handle);
                                }
                        });
                };

                if ((this.app.workspace as any)?.layoutReady) {
                        run();
                } else {
                        this.app.workspace.onLayoutReady(run);
                }
        }

        private clearTagColorCache(): void {
                this.tagColorCache.clear();
        }

        /** Opens the calendar in the right sidebar, or reveals it if it is already there. */
        async openCalendar(): Promise<void> {
                const { workspace } = this.app;
                const leaf = await this.ensureCalendarLeaf();
                if (leaf) workspace.revealLeaf(leaf);
        }

        /** Makes sure the right sidebar has a calendar tab, without switching to it. */
        private async ensureCalendarLeaf(): Promise<WorkspaceLeaf | null> {
                const { workspace } = this.app;
                const existing = workspace.getLeavesOfType(CALENDAR_VIEW)[0];
                if (existing) return existing;
                const leaf = workspace.getRightLeaf(false);
                await leaf?.setViewState({ type: CALENDAR_VIEW, active: false });
                return leaf;
        }

        /** A tag's background color: from settings first, then colored-tags or the theme. */
        getTagColor(tag: string): string | null {
                const normalized = this.normalizeTag(tag)?.toLowerCase();
                const configured = (this.settings.tagColors as any[] ?? [])
                        .find(entry => normalized && this.normalizeTag(entry?.tag)?.toLowerCase() === normalized)?.color;
                return typeof configured === 'string' && configured ? configured : this.resolveTagColor(tag);
        }

        private resolveTagColor(tag: string | null | undefined, configuredTagColorMap?: Map<string, string>): string | null {
                const normalized = this.normalizeTag(tag);
                if (!normalized) {
                        return null;
                }

                const lower = normalized.toLowerCase();
                const configuredColor = configuredTagColorMap?.get(lower);
                if (configuredColor) {
                        return configuredColor;
                }

                const themeKey = document.body?.classList?.contains('theme-dark') ? 'dark' : 'light';
                const cached = this.tagColorCache.get(lower);
                if (cached && themeKey in cached) {
                        return cached[themeKey] ?? null;
                }

                let resolved: string | null = null;
                const coloredTagsPlugin = (this.app.plugins.plugins?.['colored-tags'] as any) ?? null;
                const tagWithoutHash = normalized.slice(1);

                if (coloredTagsPlugin?.getColors && coloredTagsPlugin?.palettes) {
                        try {
                                const palette = coloredTagsPlugin.palettes?.[themeKey];
                                if (Array.isArray(palette) && palette.length) {
                                        const settings = coloredTagsPlugin.settings ?? {};
                                        const colors = coloredTagsPlugin.getColors(
                                                tagWithoutHash,
                                                palette,
                                                settings?.mixColors ?? false,
                                                settings?.transition ?? false,
                                                settings?.accessibility?.highTextContrast ?? false,
                                        );
                                        if (colors?.background && typeof colors.background === 'string') {
                                                resolved = colors.background;
                                        }
                                }
                        } catch (error) {
                                console.debug('Obsidian Plus: unable to read colored-tags palette for', normalized, error);
                        }
                }

                if (!resolved) {
                        resolved = this.sampleTagColorFromDom(normalized);
                }

                if (resolved) {
                        let cacheEntry = this.tagColorCache.get(lower);
                        if (!cacheEntry) {
                                cacheEntry = {};
                                this.tagColorCache.set(lower, cacheEntry);
                        }
                        cacheEntry[themeKey] = resolved;
                }

                return resolved;
        }

        private sampleTagColorFromDom(tag: string): string | null {
                if (typeof document === 'undefined') {
                        return null;
                }

                const normalized = this.normalizeTag(tag);
                if (!normalized) {
                        return null;
                }

                const tagName = normalized.slice(1);
                const slug = tagName.toLowerCase();

                const container = document.createElement('div');
                container.style.position = 'absolute';
                container.style.width = '0';
                container.style.height = '0';
                container.style.overflow = 'hidden';
                container.style.pointerEvents = 'none';
                container.style.opacity = '0';
                container.style.visibility = 'hidden';

                const cmRoot = document.createElement('div');
                cmRoot.className = 'cm-s-obsidian';
                container.appendChild(cmRoot);

                const cmLine = document.createElement('span');
                cmLine.className = 'cm-line';
                cmRoot.appendChild(cmLine);

                const tagSpan = document.createElement('span');
                tagSpan.className = `cm-hashtag colored-tag-${slug}`;
                tagSpan.textContent = normalized;
                cmLine.appendChild(tagSpan);

                const anchor = document.createElement('a');
                anchor.className = 'tag';
                anchor.setAttribute('href', `#${tagName}`);
                anchor.textContent = normalized;
                container.appendChild(anchor);

                document.body.appendChild(container);

                const spanStyles = window.getComputedStyle(tagSpan);
                let color = spanStyles.backgroundColor;

                if (!color || color === 'rgba(0, 0, 0, 0)' || color === 'transparent') {
                        const anchorStyles = window.getComputedStyle(anchor);
                        color = anchorStyles.backgroundColor;
                        if (!color || color === 'rgba(0, 0, 0, 0)' || color === 'transparent') {
                                color = spanStyles.color;
                        }
                }

                container.remove();

                if (!color || color === 'rgba(0, 0, 0, 0)' || color === 'transparent') {
                        return null;
                }

                return color;
        }

        /**
         * True when a path is the configured tag-list file. That file defines the tags
         * (its `- #todo …` lines are configuration, not tasks), so it is immune
         * everywhere: never flagged/colored, and never surfaced as a task result.
         */
        isTagConfigFile(path: string | null | undefined): boolean {
                const configured = this.settings.tagListFilePath;
                if (!path || !configured) return false;
                const norm = (p: string) => p.replace(/^\.?\//, '').trim();
                return norm(path) === norm(configured);
        }

        getStatusCycle(tag?: string | null): TaskStatusChar[] {
                const normalized = this.normalizeTag(tag);
                if (normalized) {
                        const configured = this.settings.statusCycles?.[normalized];
                        if (Array.isArray(configured) && configured.length) {
                                return configured;
                        }
                }
                return DEFAULT_STATUS_CYCLE;
        }

        getNextStatus(current: string | null | undefined, tag?: string | null): TaskStatusChar {
                return advanceStatus(current, this.getStatusCycle(tag));
        }

        /**
         * Sync any summary-board checkboxes that point at a given file line to a
         * new status. Used to propagate note edits back to rendered task lists
         * (and to keep duplicate renderings of the same task consistent).
         */
        refreshRenderedCheckboxes(path: string, line: number, status: string): void {
                const normalized = normalizeStatusChar(status);
                document.querySelectorAll<HTMLInputElement>('.op-toggle-task').forEach((cb) => {
                        if (cb.dataset.path === path && cb.dataset.line === String(line)) {
                                this.applyStatusToCheckbox(cb, normalized);
                        }
                });
        }

        /**
         * Reading-view rendering for board bullets. Finds list items whose leading
         * tag is a configured board tag, reads the option child bullets, and replaces
         * the item with the rendered dynamic list.
         */
        async renderBoardsInReadingView(el: HTMLElement, ctx: MarkdownPostProcessorContext): Promise<void> {
                const boardTags = this.settings.boardTags ?? {};
                if (!Object.keys(boardTags).length) return;
                const dvPlugin = (this.app.plugins.plugins as any)["dataview"];
                if (!dvPlugin || typeof dvPlugin.localApi !== "function" || !this.tagQuery) return;

                const items = Array.from(el.querySelectorAll("li")) as HTMLElement[];
                for (const li of items) {
                        if (!li.isConnected || (li as any).dataset?.opBoard) continue;
                        const anchor = li.querySelector("a.tag") as HTMLAnchorElement | null;
                        if (!anchor) continue;
                        const tag = this.normalizeTag(anchor.getAttribute("href") || anchor.textContent || "");
                        if (!tag || !(tag in boardTags)) continue;
                        // The board tag must lead the bullet text (skip option bullets like "tag: #ask").
                        const tagLabel = (anchor.textContent || "").trim();
                        if (!(li.textContent || "").trimStart().startsWith(tagLabel)) continue;

                        // Option child bullets from the nested list.
                        const childLines: string[] = [];
                        const sub = li.querySelector(":scope > ul, :scope > ol") as HTMLElement | null;
                        sub?.querySelectorAll(":scope > li").forEach((c) => {
                                const t = (c.textContent || "").trim();
                                if (t) childLines.push(t);
                        });

                        // Inline remainder = li text minus the tag and the nested list.
                        const clone = li.cloneNode(true) as HTMLElement;
                        clone.querySelectorAll(":scope > ul, :scope > ol").forEach((n) => n.remove());
                        const inline = (clone.textContent || "").replace(tagLabel, "").trim();

                        const spec = buildBoardSpec({ defaults: boardTags[tag], inline, childLines });
                        (li as any).dataset.opBoard = "1";
                        li.empty();
                        const container = li.createDiv({ cls: "op-board block-language-dataviewjs op-board-content" });
                        const child = new MarkdownRenderChild(li);
                        ctx.addChild(child);
                        try {
                                const dv = dvPlugin.localApi(ctx.sourcePath, child, container);
                                await this.tagQuery.renderQuery(dv, spec.identifier, spec.options);
                        } catch (e: any) {
                                container.setText(`obsidian-plus: ${e?.message ?? String(e)}`);
                        }
                }
        }

        /**
         * Shows `status` on a rendered checkbox the way Obsidian renders `- [c]` itself: any
         * non-space status is checked, and `data-task` carries the character. Themes style
         * alternative statuses with selectors like `input[data-task="/"]:checked`, so leaving
         * `[/]` unchecked (or indeterminate) drew it as an empty `[ ]`.
         */
        applyStatusToCheckbox(element: HTMLInputElement, status: TaskStatusChar): void {
                if (!element) return;
                const checked = status !== ' ';
                element.dataset.task = status;
                element.setAttribute('data-task', status);
                element.checked = checked;
                element.indeterminate = false;
                const aria = status === 'x' ? 'true' : status === '/' ? 'mixed' : checked ? 'true' : 'false';
                element.setAttribute('aria-checked', aria);

                // The list item carries the status too (`li[data-task="/"] > input:checked`,
                // `.is-checked`); keep it in step after a click cycles the status.
                const item = element.closest('li');
                if (item) {
                        item.setAttribute('data-task', status);
                        item.classList.toggle('is-checked', checked);
                }
        }

        async changeTaskStatus(task: Task, status: string): void {
                await this.taskManager.changeDvTaskStatus(task, status);
        }
	async updateTask(task: Task, options: UpdateTaskOptions): void {
		await this.taskManager.updateDvTask(task, options);
	}
        async getTaskContext(task): Promise<any> {
                if (!task) {
                        return null;
                }

                const parents = await this.taskManager.getDvTaskParents(task);
                const children = await this.taskManager.getDvTaskChildren(task);
                const linksFromTask = await this.taskManager.getDvTaskLinks(task);
                const linksToTask = await this.taskManager.getDvTaskLinksTo(task);
                const blockId = await this.taskManager.resolveTaskBlockId(task);

                return {
                        parents,
                        children,
                        links: linksFromTask,
                        linksFromTask,
                        linksToTask,
                        blockId,
                };
        }
}

class SampleModal extends Modal {
	constructor(app: App) {
		super(app);
	}

	onOpen() {
		const {contentEl} = this;
		contentEl.setText('Woah!');
	}

	onClose() {
		const {contentEl} = this;
		contentEl.empty();
	}
}
