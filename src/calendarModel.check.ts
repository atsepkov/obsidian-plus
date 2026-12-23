// Self-check for calendarModel.ts. Run: ./node_modules/.bin/esbuild src/calendarModel.check.ts --bundle --platform=node | node
import { strict as assert } from 'assert';
import * as momentModule from 'moment';
import {
    addDays, addMonths, fillTemplate, MAX_DOTS, monthGrid, nearestDay, rankByDays, shiftDayByMonths, shorten, splitTags, summarizeNote, tagMatches,
} from './calendarModel';

// The bundler resolves moment to either a namespace or the function itself.
const moment: any = (momentModule as any).default ?? momentModule;

// Date steps across month, year and leap boundaries.
assert.equal(addDays('2026-12-31', 1), '2027-01-01');
assert.equal(addDays('2028-02-28', 1), '2028-02-29');
assert.equal(addDays('2027-02-28', 1), '2027-03-01');
assert.equal(addMonths('2026-12', 1), '2027-01');
assert.equal(addMonths('2026-01', -1), '2025-12');
assert.equal(addMonths('2026-05', -12), '2025-05');
assert.equal(shiftDayByMonths('2027-01-31', 1), '2027-02-28');
assert.equal(shiftDayByMonths('2028-02-29', -12), '2027-02-28');

// The grid: December 2026 starts on a Tuesday.
const sunday = monthGrid('2026-12', 0);
assert.equal(sunday.length, 6);
assert.equal(sunday[0][0], '2026-11-29');
assert.equal(sunday[0][2], '2026-12-01');
assert.equal(monthGrid('2026-12', 1)[0][0], '2026-11-30');
// A month starting on the first day of the week gets no leading row.
assert.equal(monthGrid('2026-02', 0)[0][0], '2026-02-01');
for (const month of ['2026-02', '2026-08', '2027-05', '2028-02']) {
    for (const first of [0, 1, 6]) {
        const days = monthGrid(month, first).flat();
        assert.equal(new Set(days).size, 42);
        assert.ok(days.includes(`${month}-01`) && days.includes(addDays(`${addMonths(month, 1)}-01`, -1)));
    }
}
// Weekly note names use the week's year, not the calendar year.
assert.equal(moment(sunday[4][0]).format('gggg-[W]ww'), '2027-W01');

// Tag jumps skip the current day and work across years, whatever the order.
const days = ['2026-12-09', '2025-03-01', '2026-12-20'];
assert.equal(nearestDay(days, '2026-12-20', -1), '2026-12-09');
assert.equal(nearestDay(days, '2026-12-09', -1), '2025-03-01');
assert.equal(nearestDay(days, '2025-03-01', -1), null);
assert.equal(nearestDay(days, '2026-01-01', 1), '2026-12-09');

assert.ok(tagMatches('#Work/deep', '#work'));
assert.ok(!tagMatches('#workout', '#work'));

// Nested tags count toward the outermost one, and a naked tag keeps its children under it.
const nested = summarizeNote([
    '- #small one',
    '- #big',
    '\t- [/] #claude investigate the calendar',
    '\t\t- with a long explanation underneath it',
    '\t- second entry',
].join('\n'));
assert.deepEqual(nested.map(t => t.tag), ['#big', '#small']);
assert.equal(nested[1].bullets[0].text, '#small one');
assert.equal(nested[0].bullets.length, 1);
assert.equal(nested[0].bullets[0].text, '#big');
assert.deepEqual(nested[0].bullets[0].children, [
    {
        line: 2,
        text: '#claude investigate the calendar',
        children: [{ line: 3, text: 'with a long explanation underneath it', children: [] }],
    },
    { line: 4, text: 'second entry', children: [] },
]);
// Children of an image-only bullet move up instead of vanishing.
assert.deepEqual(
    summarizeNote('- #x top\n\t- ![[a.png]]\n\t\t- caption')[0].bullets[0].children.map(b => b.text), ['caption']);

// Tags become pills in place; code and issue numbers stay text.
assert.deepEqual(splitTags('#a and #b/c, `#no` #12'), [
    { text: '#a', isTag: true },
    { text: ' and ', isTag: false },
    { text: '#b/c', isTag: true },
    { text: ', `#no` #12', isTag: false },
]);

// Long bullets stop at the first comma that leaves enough to read.
assert.equal(shorten('there is a use case for K3 to hire K2, perhaps via policy layer'), 'there is a use case for K3 to hire K2…');
assert.equal(shorten('speed, population growth'), 'speed, population growth');
assert.equal(shorten('speed, population growth and the rest, then more of it'), 'speed, population growth and the rest…');
assert.equal(shorten('the total cost comes to $12,500 (parts, labor) for the roof, before tax'),
    'the total cost comes to $12,500 (parts, labor) for the roof…');
assert.equal(shorten('call the function `render(a, b)` before anything else happens'),
    'call the function `render(a, b)` before anything else happens');

// The same tag adds up across the note, ignoring case; first tag on a bullet wins.
const repeated = summarizeNote('- #a xxxx #b\n- #c yyyyyyyyyyyyyyy\n\n## More\n- #A xxxxxxxxxxxxxxxxxxxxxx');
assert.deepEqual(repeated.map(t => t.tag), ['#a', '#c']);
assert.equal(repeated[0].bullets.length, 2);

// An untagged parent does not hide a tag below it, and a heading ends the outline.
assert.deepEqual(summarizeNote('- plain\n\t- #x hello').map(t => t.tag), ['#x']);
assert.equal(summarizeNote('- #x hello\n# Heading\n  stray text')[0].size, '#x hello'.length);

// Stitch links and emphasis are dropped from the text shown in the sidebar.
assert.equal(summarizeNote('- #x [[2026-01-01#^abc|‹]] *#meeting Big plan* 2*3')[0].bullets[0].text, '#x  #meeting Big plan 2*3');

// Links, URLs and embeds add no size.
const plain = summarizeNote('- #x see')[0].size;
assert.equal(summarizeNote('- #x see [[A very long note name]]')[0].size, plain);
assert.equal(summarizeNote('- #x see https://example.com/a/very/long/path')[0].size, plain);
assert.equal(summarizeNote('- #x see\n\t- ![[Screenshot.png]]')[0].size, plain);

// Tags in code are not tags; neither are issue numbers.
assert.deepEqual(summarizeNote('```\n- #x hello\n```\n- `#y` text\n- fix #12'), []);
assert.deepEqual(summarizeNote('```\n- #x\n```\n- #z hi').map(t => t.tag), ['#z']);

// Ranking feeds the dots, which are capped.
const many = summarizeNote(['a', 'bb', 'ccc', 'dddd', 'eeeee'].map(t => `- #${t}`).join('\n'));
assert.deepEqual(many.slice(0, MAX_DOTS).map(t => t.tag), ['#eeeee', '#dddd', '#ccc', '#bb']);

// A month ranks by days, not by volume; writing breaks ties and one-day tags drop out.
const month = ['- #a x\n- #b xxxx', '- #A x\n- #b xxxx', '- #a x\n- #once a very long entry', '- #c x', '- #c x']
    .map(summarizeNote);
assert.deepEqual(rankByDays(month), [{ tag: '#a', days: 3 }, { tag: '#b', days: 2 }, { tag: '#c', days: 2 }]);
assert.deepEqual(rankByDays([summarizeNote('- #once x')]), [{ tag: '#once', days: 1 }]);
assert.deepEqual(rankByDays([]), []);

// Core placeholders are filled; Templater's own syntax is left for Templater.
assert.equal(
    fillTemplate('{{title}} {{date:YYYY-MM}} {{date}} <% tp.x %>', 'T', f => moment('2026-12-05').format(f), () => ''),
    'T 2026-12 2026-12-05 <% tp.x %>',
);

console.log('calendarModel: ok');
