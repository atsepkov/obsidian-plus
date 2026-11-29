// Self-check for searchMatch.ts. Run: ./node_modules/.bin/esbuild src/searchMatch.check.ts --bundle --platform=node | node
import { strict as assert } from 'assert';
import { matchOutline, matchQuality, tokenize, excerptAround, QUALITY } from './searchMatch';

const lower = (xs: string[]) => xs.map(x => x.toLowerCase());

// Word, prefix and substring hits rank in that order.
assert.equal(matchQuality('sweeney', '2904 sweeney marketing'), QUALITY.word);
assert.equal(matchQuality('swee', '2904 sweeney marketing'), QUALITY.prefix);
assert.equal(matchQuality('eene', '2904 sweeney marketing'), QUALITY.substring);
assert.equal(matchQuality('zzz', '2904 sweeney marketing'), QUALITY.none);
// A later whole-word hit beats an earlier partial one.
assert.equal(matchQuality('reply', 'replying is a reply'), QUALITY.word);

// The 11/20 shape: a naked tag, a filing bullet, a link to the section with the text.
const lines = lower([
    '#investing',
    '2904 Sweeney marketing',
    '[[#Response on Zillow]]',
    '[ ] #outreach Alma Homes PM',
    'looks like a remote PM company w/ flat $497/mo fee',
]);
const depths = [0, 1, 2, 1, 2];
const linked = [null, null, "response on zillow yes, it's available. you can apply directly through zillow", null, null];

// Words split across parent and child lines still match, showing the deeper line.
const split = matchOutline(tokenize('sweeney response'), lines, depths);
assert.ok(split, 'parent + child words should match');
assert.equal(split!.index, 2);
assert.equal(split!.sameLine, false);

// Siblings do not pool their words: "sweeney" and "alma" sit in different branches.
assert.equal(matchOutline(tokenize('sweeney alma'), lines, depths), null);

// The root never matches by borrowing every word from below.
const rootOnly = matchOutline(tokenize('alma remote'), lines, depths);
assert.ok(rootOnly);
assert.notEqual(rootOnly!.index, 0);

// Text that only lives in the linked section is found, and flagged as such.
const viaLink = matchOutline(tokenize('sweeney apply'), lines, depths, linked);
assert.ok(viaLink, 'linked text should count');
assert.equal(viaLink!.index, 2);
assert.equal(viaLink!.viaLink, true);
assert.equal(matchOutline(tokenize('sweeney apply'), lines, depths), null, 'without the link text there is no match');

// A line holding every word outranks the same words spread over the outline.
const spreadLines = lower(['#reply', 'zillow', 'response']);
const sameLines = lower(['#reply', 'zillow response']);
const spread = matchOutline(tokenize('zillow response'), spreadLines, [0, 1, 2])!;
const same = matchOutline(tokenize('zillow response'), sameLines, [0, 1])!;
assert.ok(same.sameLine && !spread.sameLine);
assert.ok(same.score > spread.score, `same-line ${same.score} should beat spread ${spread.score}`);

// ...but a spread match still beats nothing, and children count less than the line itself.
const parentHit = matchOutline(tokenize('marketing'), lower(['#x', 'marketing', 'detail']), [0, 1, 2])!;
assert.equal(parentHit.index, 1);

// The vault-wide floor drops mid-word hits.
assert.ok(matchOutline(['eene'], lines, depths));
assert.equal(matchOutline(['eene'], lines, depths, undefined, { minQuality: QUALITY.prefix }), null);

// Missing depths fall back to "root plus flat children", the old behaviour.
assert.ok(matchOutline(tokenize('alma'), lines));

// An empty query matches the root, which the finder treats as "show everything".
assert.deepEqual(matchOutline([], lines, depths), { index: 0, score: 0, sameLine: true, viaLink: false });

// Excerpts centre on the first hit.
const long = 'a '.repeat(100) + 'the withdrawn application' + ' b'.repeat(100);
const cut = excerptAround(long, ['withdrawn'], 60);
assert.ok(cut.includes('withdrawn') && cut.startsWith('…') && cut.endsWith('…'));

console.log('searchMatch: ok');
