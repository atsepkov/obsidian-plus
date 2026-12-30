// The op-claude helper scripts ship inside main.js and are written into <vault>/.bin on load,
// so a vault works on any machine the plugin reaches without a checkout of this repo.

/**
 * Make every script in `scripts` a real executable file in `dir` with exactly that content.
 * A symlink of the same name (the old per-machine setup) is replaced, never written through.
 * Returns the names that were written or fixed. Desktop only: needs Node's fs.
 */
export function installScripts(scripts: Record<string, string>, dir: string): string[] {
    const fs = require('fs');
    const path = require('path');
    fs.mkdirSync(dir, { recursive: true });
    const changed: string[] = [];
    for (const name of Object.keys(scripts)) {
        const file = path.join(dir, name);
        let st: any = null;
        try { st = fs.lstatSync(file); } catch (e) { /* not there yet */ }
        if (st && st.isFile() && !st.isSymbolicLink() && fs.readFileSync(file, 'utf8') === scripts[name]) {
            if ((st.mode & 0o111) !== 0o111) { fs.chmodSync(file, 0o755); changed.push(name); }
            continue;
        }
        // Write beside it and rename over it: a script that is running keeps its old file, and
        // a symlink is replaced rather than followed.
        const tmp = `${file}.tmp-${process.pid}`;
        fs.writeFileSync(tmp, scripts[name], { mode: 0o755 });
        fs.chmodSync(tmp, 0o755);
        fs.renameSync(tmp, file);
        changed.push(name);
    }
    return changed;
}
