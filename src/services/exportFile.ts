import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

export type SaveStatus = "saved" | "stale" | "source" | "exists" | "conflict" | "linkUnsupported" | "linkFailed" | "failed";

/** Publishes a closed, complete file under a new name without replacing an existing entry. */
export async function saveNewExport(destination: string, source: string | undefined, content: string,
    isCurrent: () => boolean): Promise<{ readonly status: SaveStatus; readonly cleanupFailed: boolean }> {
    let temporary: string | undefined;
    let status: SaveStatus;
    let cleanupFailed = false;
    try {
        status = await save();
    } catch {
        status = "failed";
    } finally {
        if (temporary) {
            try {
                await fs.unlink(temporary);
            } catch (error) {
                cleanupFailed = errorCode(error) !== "ENOENT";
            }
        }
    }
    return { status, cleanupFailed };

    async function save(): Promise<SaveStatus> {
        const name = basename(destination);
        if (process.platform === "win32" && /:|[. ]$/.test(name)) {
            return "failed";
        }
        const directory = await fs.realpath(dirname(destination));
        const target = join(directory, name);
        const entry = await statIfPresent(() => fs.lstat(target, { bigint: true }));
        if (!isCurrent()) {
            return "stale";
        }
        if (source && await isSource(source, target, entry !== undefined)) {
            return "source";
        }
        if (entry) {
            return "exists";
        }

        if (!isCurrent()) {
            return "stale";
        }
        const candidate = join(directory, `.cfs-export-${randomUUID()}.tmp`);
        const file = await fs.open(candidate, "wx", 0o600);
        temporary = candidate;
        try {
            await file.writeFile(content, "utf8");
        } finally {
            await file.close();
        }
        if (!isCurrent()) {
            return "stale";
        }
        try {
            await fs.link(candidate, target);
        } catch (error) {
            const code = errorCode(error);
            if (code === "EEXIST") {
                return "conflict";
            }
            if (code === "ENOTSUP" || code === "EOPNOTSUPP" || code === "ENOSYS" || code === "EXDEV") {
                return "linkUnsupported";
            }
            return "linkFailed";
        }
        return "saved";
    }
}

async function isSource(source: string, target: string, exists: boolean): Promise<boolean> {
    const originalPath = await statIfPresent(() => fs.realpath(source));
    if (originalPath === undefined) {
        // An open editor can outlive its file. Still reject its original path.
        const parent = await statIfPresent(() => fs.realpath(dirname(source)));
        const sourcePath = parent ? join(parent, basename(source)) : resolve(source);
        if (process.platform === "win32" ? sourcePath.toLowerCase() === target.toLowerCase() : sourcePath === target) {
            return true;
        }
    } else if (originalPath === target || (exists && originalPath === await statIfPresent(() => fs.realpath(target)))) {
        return true;
    }
    if (!exists) {
        return false;
    }
    const original = await statIfPresent(() => fs.stat(source, { bigint: true }));
    const chosen = await statIfPresent(() => fs.stat(target, { bigint: true }));
    return original !== undefined && chosen !== undefined && original.ino !== 0n
        && original.dev === chosen.dev && original.ino === chosen.ino;
}

async function statIfPresent<T>(stat: () => Promise<T>): Promise<T | undefined> {
    try {
        return await stat();
    } catch (error) {
        if (errorCode(error) === "ENOENT") {
            return undefined;
        }
        throw error;
    }
}

function errorCode(error: unknown): unknown {
    return error instanceof Error && "code" in error ? error.code : undefined;
}
