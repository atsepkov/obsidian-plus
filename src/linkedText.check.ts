// Self-check for linkedText.ts. Run: ./node_modules/.bin/esbuild src/linkedText.check.ts --bundle --platform=node --external:obsidian | node
import { strict as assert } from 'assert';
import { parseAnchoredLinks, sliceHeadingSection, sliceBlock, resolveLineLinks } from './linkedText';

// Only anchored links count; aliases and embeds are fine, whole-note links are skipped.
assert.deepEqual(parseAnchoredLinks('- [[#Response on Zillow]]'), [{ path: '', anchor: 'Response on Zillow' }]);
assert.deepEqual(parseAnchoredLinks('see [[2026-11-06#^4ia8p|‹]] #investing'), [{ path: '2026-11-06', anchor: '^4ia8p' }]);
assert.deepEqual(parseAnchoredLinks('![[Lakeside#Header image]]'), [{ path: 'Lakeside', anchor: 'Header image' }]);
assert.deepEqual(parseAnchoredLinks('[[Note#Parent#Child]]'), [{ path: 'Note', anchor: 'Child' }]);
assert.deepEqual(parseAnchoredLinks('post: [[Six Months In]]'), []);
assert.deepEqual(parseAnchoredLinks('https://example.com/page#frag'), []);

const note = [
    '## Notes & Tasks',
    '- #investing',
    '\t- 2904 Sweeney marketing',
    '\t\t- [[#Response on Zillow]]',
    '\t\t- idea ^abc12',
    '\t\t\t- detail under the idea',
    '\t\t- sibling',
    '',
    '#### Response on Zillow',
    "Yes, it's available. You can apply directly through Zillow.",
    '#### Rejection Response (Application Withdrawn)',
    'Hi Suheily, thanks for letting me know.',
    '```',
    '# not a heading',
    '```',
    '## Reflection & Plan',
    'para line one',
    'para line two ^para1',
];

// A section runs to the next heading at the same or higher level.
assert.equal(sliceHeadingSection(note, 'Response on Zillow'), "Response on Zillow\nYes, it's available. You can apply directly through Zillow.");
// Headings in fenced code are not section breaks, and punctuation in the name is matched loosely.
const rejection = sliceHeadingSection(note, 'rejection response (application withdrawn)');
assert.ok(rejection && rejection.includes('Suheily') && rejection.includes('# not a heading') && !rejection.includes('Reflection'));
assert.equal(sliceHeadingSection(note, 'No Such Heading'), null);

// A block on a list item takes its children with it; a paragraph block takes the paragraph.
assert.equal(sliceBlock(note, 'abc12'), '- idea ^abc12\n- detail under the idea');
assert.equal(sliceBlock(note, 'para1'), 'para line one\npara line two ^para1');
assert.equal(sliceBlock(note, 'missing'), null);

// Same-note links resolve against the source note; others go through the resolver.
const notes: Record<string, string[]> = { 'Daily/2026-11-20.md': note, 'Daily/2026-11-06.md': ['- china suppliers ^4ia8p'] };
const read = (path: string) => notes[path] ?? null;
const resolve = (link: string) => (link === '2026-11-06' ? 'Daily/2026-11-06.md' : null);
assert.ok(resolveLineLinks('[[#Response on Zillow]]', 'Daily/2026-11-20.md', read, resolve)?.includes('apply directly'));
assert.equal(resolveLineLinks('see [[2026-11-06#^4ia8p|‹]]', 'Daily/2026-11-20.md', read, resolve), '- china suppliers ^4ia8p');
assert.equal(resolveLineLinks('[[Gone#Heading]]', 'Daily/2026-11-20.md', read, resolve), null);

console.log('linkedText: ok');
