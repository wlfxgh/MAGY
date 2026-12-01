import * as fs from "node:fs";
import * as path from "node:path";

export const MAX_SNAPSHOT_BYTES = 256 * 1024;
export interface FileSnapshot {
    before: string | null; // null means the file was created in this turn
    after: string;
}

export function fileKey(file: string): string {
    const key = path.normalize(file);
    return process.platform === "win32" ? key.toLowerCase() : key;
}

export function sameFile(a: string, b: string): boolean {
    if (fileKey(a) === fileKey(b)) { return true; }
    try { return fileKey(fs.realpathSync(a)) === fileKey(fs.realpathSync(b)); }
    catch { return false; }
}

/** undefined = unavailable, null = checked absent, string = exact, reversible UTF-8 bytes. */
export function readSnapshot(file: string, roots: readonly string[]): string | null | undefined {
    const full = path.resolve(file);
    try {
        const parent = fs.realpathSync(path.dirname(full));
        const allowed = roots.some((root) => {
            const relative = path.relative(path.resolve(root), full);
            if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
                return false;
            }
            return fileKey(path.join(parent, path.basename(full))) === fileKey(path.join(fs.realpathSync(root), relative));
        });
        if (!allowed) { return undefined; }
        const stat = fs.lstatSync(full, { throwIfNoEntry: false });
        if (!stat) { return null; }
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_SNAPSHOT_BYTES) { return undefined; }
        const raw = fs.readFileSync(full);
        const text = raw.toString("utf8");
        return !text.includes("\0") && raw.equals(Buffer.from(text)) ? text : undefined;
    } catch {
        return undefined;
    }
}

/** Repeat the byte and editor checks after the confirmation dialog, immediately before the change. */
export function restoreSnapshot(file: string, snapshot: FileSnapshot, roots: readonly string[], dirty: () => boolean): boolean {
    if (readSnapshot(file, roots) !== snapshot.after || dirty()) { return false; }
    if (snapshot.before === null) {
        fs.unlinkSync(file);
    } else {
        fs.writeFileSync(file, snapshot.before, "utf8");
    }
    return true;
}
