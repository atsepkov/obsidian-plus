// Self-check for sectionIndex.ts. Run: ./node_modules/.bin/esbuild src/sectionIndex.check.ts --bundle --platform=node --external:obsidian | node
import { strict as assert } from 'assert';
import { extractSections, extractTags, dropBoilerplate } from './sectionIndex';

const note = [
    '---',
    'tags: [daily]',
    '---',
    '## Agenda',
    '> [!todo]- Today',
    '> ```tasks',
    '> not done',
    '> ```',
    '## Notes & Tasks',
    '- #investing',
    '\t- 2904 Sweeney marketing',
    '\t\t- [[#Response on Zillow]]',
    '',
    '#### Response on Zillow',
    "Yes, it's available. You can apply directly through Zillow.",
    '#### #reply Response to 0/3 Match',
    'Hi [Name], thanks for your interest.',
    '- Move-in date',
    '\t- exact day if possible',
    '- Number of adults, and any pets',
    '',
    'Once I have that, I will connect you with Max.',
    '### Handling Simone',
    '#### Text',
    'Hi Simone, quick note.',
    '```js',
    '# not a heading',
    '```',
    '## Reflection & Plan',
];

const sections = extractSections(note);
const byHeading = new Map(sections.map(s => [s.heading, s]));

// Callout-only and container sections are skipped; empty headings too.
assert.ok(!byHeading.has('Agenda'), 'callout-only section is skipped');
assert.ok(!byHeading.has('Notes & Tasks'), 'tagged-bullet container is skipped');
assert.ok(!byHeading.has('Handling Simone'), 'heading with no body of its own is skipped');
assert.ok(!byHeading.has('Reflection & Plan'), 'empty section is skipped');

// A plain section: heading, then its paragraph.
const zillow = byHeading.get('Response on Zillow')!;
assert.deepEqual(zillow.lines, ['Response on Zillow', "Yes, it's available. You can apply directly through Zillow."]);
assert.deepEqual(zillow.depths, [0, 1]);
assert.equal(zillow.line, 13);
assert.deepEqual(zillow.trail, ['Notes & Tasks']);
assert.deepEqual(zillow.tags, []);

// A tagged heading files the section; list nesting is kept; the body is copyable as written.
const match = byHeading.get('#reply Response to 0/3 Match')!;
assert.deepEqual(match.tags, ['#reply']);
assert.deepEqual(match.depths, [0, 1, 1, 2, 1, 1]);
assert.equal(match.lines[3], 'exact day if possible');
assert.ok(match.body.startsWith('Hi [Name]') && match.body.endsWith('connect you with Max.'));
assert.ok(match.body.includes('\t- exact day if possible'));

// Subsections carry their parents; code fences are neither headings nor body.
const text = byHeading.get('Text')!;
assert.deepEqual(text.trail, ['Notes & Tasks', 'Handling Simone']);
assert.deepEqual(text.lines, ['Text', 'Hi Simone, quick note.']);

// Tags: words only, not headings-in-links or numbers.
assert.deepEqual(extractTags('#reply Response to 0/3 Match'), ['#reply']);
assert.deepEqual(extractTags('see [[#Heading]] and #2024 and #a/b-c'), ['#a/b-c']);

// Template text repeated across notes is dropped; a heading reused with different text is not.
const boiler = { lines: ['Agenda', 'See [[Workflow]] for usage information.'] };
const kept = dropBoilerplate([
    ...Array.from({ length: 5 }, () => ({ ...boiler })),
    ...Array.from({ length: 5 }, (_, i) => ({ lines: ['Agenda', `call #${i}`] })),
]);
assert.equal(kept.length, 5);
assert.ok(kept.every(e => e.lines[1].startsWith('call')));

console.log('sectionIndex: ok');
