import * as esbuild from "esbuild";
import { spawn } from "node:child_process";

const watch = process.argv.includes("--watch");
const withTsc = process.argv.includes("--with-tsc");

/** @type {import("esbuild").BuildOptions} */
const jsOptions = {
    entryPoints: ["src/webview/main.ts"],
    bundle: true,
    outfile: "out/webview/ui.js",
    format: "iife",
    platform: "browser",
    target: "es2022",
    sourcemap: true,
    charset: "utf8",
    logLevel: "info",
};

/** @type {import("esbuild").BuildOptions} */
const cssOptions = {
    entryPoints: ["src/webview/styles/index.css"],
    bundle: true,
    outfile: "out/webview/ui.css",
    minify: false,
    sourcemap: true,
    charset: "utf8",
    logLevel: "info",
};

if (watch) {
    const [jsCtx, cssCtx] = await Promise.all([
        esbuild.context(jsOptions),
        esbuild.context(cssOptions),
    ]);
    await Promise.all([jsCtx.watch(), cssCtx.watch()]);
    if (withTsc) {
        const tsc = spawn("npx", ["tsc", "-watch", "-p", "./"], {
            stdio: "inherit",
            shell: process.platform === "win32",
        });
        const stop = async () => {
            tsc.kill();
            await Promise.all([jsCtx.dispose(), cssCtx.dispose()]);
            process.exit(0);
        };
        process.on("SIGINT", () => void stop());
        process.on("SIGTERM", () => void stop());
    }
} else {
    await Promise.all([esbuild.build(jsOptions), esbuild.build(cssOptions)]);
}
