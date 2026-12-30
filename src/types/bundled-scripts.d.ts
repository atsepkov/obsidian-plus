// Filled in by esbuild.config.mjs with the text of every file in mcp/bin.
declare module 'bundled-scripts' {
    const scripts: Record<string, string>;
    export default scripts;
}
