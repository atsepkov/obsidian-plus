// Self-check for scriptInstall.ts. Run: ./node_modules/.bin/esbuild src/scriptInstall.check.ts --bundle --platform=node --external:obsidian | node
import { strict as assert } from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { installScripts } from './scriptInstall';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'op-scripts-'));
const bin = path.join(tmp, 'vault', '.bin');
const scripts = { 'op-a': '#!/bin/bash\necho a\n', 'op-b': '#!/bin/bash\necho b\n' };

// Fresh vault: the folder is made and every script lands as an executable real file.
assert.deepEqual(installScripts(scripts, bin).sort(), ['op-a', 'op-b']);
for (const name of Object.keys(scripts)) {
    const st = fs.lstatSync(path.join(bin, name));
    assert.ok(st.isFile() && !st.isSymbolicLink(), `${name} is a real file`);
    assert.equal(st.mode & 0o111, 0o111, `${name} is executable`);
    assert.equal(fs.readFileSync(path.join(bin, name), 'utf8'), scripts[name]);
}

// Nothing changed: nothing is rewritten.
assert.deepEqual(installScripts(scripts, bin), []);

// A stale copy is replaced; a copy that lost its executable bit gets it back.
fs.writeFileSync(path.join(bin, 'op-a'), 'old');
fs.chmodSync(path.join(bin, 'op-b'), 0o644);
assert.deepEqual(installScripts(scripts, bin).sort(), ['op-a', 'op-b']);
assert.equal(fs.readFileSync(path.join(bin, 'op-a'), 'utf8'), scripts['op-a']);
assert.equal(fs.lstatSync(path.join(bin, 'op-b')).mode & 0o111, 0o111);

// A symlink into a checkout is replaced by a real file, and the file it pointed at is untouched.
const target = path.join(tmp, 'checkout-op-a');
fs.writeFileSync(target, 'checkout version');
fs.unlinkSync(path.join(bin, 'op-a'));
fs.symlinkSync(target, path.join(bin, 'op-a'));
assert.deepEqual(installScripts(scripts, bin), ['op-a']);
assert.ok(!fs.lstatSync(path.join(bin, 'op-a')).isSymbolicLink());
assert.equal(fs.readFileSync(target, 'utf8'), 'checkout version');

// A dangling symlink (checkout missing on this machine) is replaced too.
fs.unlinkSync(path.join(bin, 'op-b'));
fs.symlinkSync(path.join(tmp, 'nowhere'), path.join(bin, 'op-b'));
assert.deepEqual(installScripts(scripts, bin), ['op-b']);
assert.equal(fs.readFileSync(path.join(bin, 'op-b'), 'utf8'), scripts['op-b']);

// Files the plugin does not ship are left alone.
fs.writeFileSync(path.join(bin, 'mine'), 'x');
installScripts(scripts, bin);
assert.equal(fs.readFileSync(path.join(bin, 'mine'), 'utf8'), 'x');

fs.rmSync(tmp, { recursive: true, force: true });
console.log('scriptInstall: ok');
