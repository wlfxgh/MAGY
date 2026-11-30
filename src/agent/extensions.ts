import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type {
    ExtensionScope,
    ExtensionsStateView,
    McpServerInput,
    McpServerView,
    McpTransport,
    SkillInput,
    SkillView,
} from "../chat/types";
import { asRecord, errorMessage } from "../util";

export interface ExtensionPaths {
    homeDir?: string;
    workspaceRoots?: string[];
}

export interface AcpMcpServerPayload {
    name: string;
    type?: "http";
    command?: string;
    args?: string[];
    env?: Array<{ name: string; value: string }>;
    url?: string;
    headers?: Array<{ name: string; value: string }>;
}

export interface ResolvedExtensionLocations {
    homeDir: string;
    primaryWorkspace?: string;
    workspaceRoots: string[];
    globalMcpPath: string;
    workspaceMcpPath?: string;
    globalSkillsDir: string;
    globalConfigSkillsDir: string;
    globalLegacySkillsDir: string;
    builtinSkillsDir: string;
    workspaceSkillsDir?: string;
}

const SKILL_FILE = "SKILL.md";
const SKILL_DISABLED_FILE = "SKILL.md.disabled";
const SKILL_EXTRA_DIRS = ["scripts", "references", "examples", "resources"];
const WORKSPACE_DOT_DIRS = [".agents", ".agent", "_agents", "_agent"];

/** Resolves all global and workspace paths used for MCP and Skill configuration. */
export function resolveExtensionLocations(paths?: ExtensionPaths): ResolvedExtensionLocations {
    const homeDir = paths?.homeDir || os.homedir();
    const workspaceRoots = (paths?.workspaceRoots ?? []).filter((item) => Boolean(item && item.trim()));
    const primaryWorkspace = workspaceRoots[0];
    return {
        homeDir,
        primaryWorkspace,
        workspaceRoots,
        globalMcpPath: path.join(homeDir, ".gemini", "config", "mcp_config.json"),
        workspaceMcpPath: primaryWorkspace ? path.join(primaryWorkspace, ".agents", "mcp_config.json") : undefined,
        globalSkillsDir: path.join(homeDir, ".agents", "skills"),
        globalConfigSkillsDir: path.join(homeDir, ".gemini", "config", "skills"),
        globalLegacySkillsDir: path.join(homeDir, ".gemini", "antigravity", "skills"),
        builtinSkillsDir: path.join(homeDir, ".gemini", "antigravity-cli", "builtin", "skills"),
        workspaceSkillsDir: primaryWorkspace ? path.join(primaryWorkspace, ".agents", "skills") : undefined,
    };
}

/** Loads the complete MCP servers and Skills state for the UI and session binding. */
export async function loadExtensionsState(paths?: ExtensionPaths): Promise<ExtensionsStateView> {
    const loc = resolveExtensionLocations(paths);
    const [globalMcp, workspaceMcp, skills] = await Promise.all([
        readMcpConfigFile(loc.globalMcpPath, "global"),
        loc.workspaceMcpPath ? readMcpConfigFile(loc.workspaceMcpPath, "workspace") : Promise.resolve([]),
        discoverSkills(paths),
    ]);
    return {
        loading: false,
        hasWorkspace: Boolean(loc.primaryWorkspace),
        globalMcpPath: loc.globalMcpPath,
        workspaceMcpPath: loc.workspaceMcpPath,
        globalSkillsDir: loc.globalSkillsDir,
        workspaceSkillsDir: loc.workspaceSkillsDir,
        mcpServers: [...workspaceMcp, ...globalMcp],
        skills,
    };
}

/** Reads and parses a `mcp_config.json` file into normalized view entries. */
export async function readMcpConfigFile(filePath: string, scope: ExtensionScope): Promise<McpServerView[]> {
    let raw: string;
    try {
        raw = await fs.readFile(filePath, "utf8");
    } catch {
        return [];
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return [];
    }
    const root = asRecord(parsed);
    const serversObj = asRecord(root.mcpServers);
    const list: McpServerView[] = [];
    for (const [name, entryRaw] of Object.entries(serversObj)) {
        if (!name.trim()) {
            continue;
        }
        const entry = asRecord(entryRaw);
        const url = firstString(entry.url, entry.serverUrl);
        const transport: McpTransport = url ? "http" : "stdio";
        const command = firstString(entry.command);
        if (transport === "stdio" && !command) {
            continue;
        }
        const args = Array.isArray(entry.args)
            ? entry.args.map((item) => String(item))
            : [];
        const env = readStringMap(entry.env);
        const headers = readStringMap(entry.headers);
        list.push({
            id: `${scope}:${name}`,
            name,
            scope,
            transport,
            enabled: entry.disabled !== true,
            command,
            args: args.length ? args : undefined,
            env: Object.keys(env).length ? env : undefined,
            url,
            headers: Object.keys(headers).length ? headers : undefined,
            configPath: filePath,
        });
    }
    return list.sort((a, b) => a.name.localeCompare(b.name));
}

/** Saves (adds or updates) an MCP server entry in the target global or workspace `mcp_config.json`. */
export async function saveMcpServer(input: McpServerInput, paths?: ExtensionPaths): Promise<void> {
    const loc = resolveExtensionLocations(paths);
    const filePath = mcpPathForScope(loc, input.scope);
    const name = String(input.name || "").trim();
    if (!name || /[\r\n\0]/.test(name)) {
        throw new Error("请输入有效的 MCP 服务器名称");
    }
    const transport: McpTransport = input.transport === "http" ? "http" : "stdio";
    if (transport === "stdio" && !String(input.command || "").trim()) {
        throw new Error("Stdio 模式需要填写启动命令");
    }
    if (transport === "http") {
        const url = String(input.url || "").trim();
        if (!/^https?:\/\/.+/i.test(url)) {
            throw new Error("HTTP 模式需要填写有效的 http:// 或 https:// 地址");
        }
    }

    const root = await readJsonRecord(filePath);
    const servers = { ...asRecord(root.mcpServers) };
    const originalName = input.originalName?.trim();
    if (originalName && originalName !== name && Object.prototype.hasOwnProperty.call(servers, name)) {
        throw new Error(`已存在名为「${name}」的 MCP 服务器`);
    }
    const previous = asRecord(originalName ? servers[originalName] : servers[name]);
    if (originalName && originalName !== name) {
        delete servers[originalName];
    }

    const entry: Record<string, unknown> = { ...previous };
    delete entry.command;
    delete entry.args;
    delete entry.env;
    delete entry.url;
    delete entry.serverUrl;
    delete entry.headers;

    if (transport === "http") {
        const url = String(input.url || "").trim();
        if (typeof previous.serverUrl === "string" && !previous.url) {
            entry.serverUrl = url;
        } else {
            entry.url = url;
        }
        const headers = cleanStringMap(input.headers);
        if (Object.keys(headers).length) {
            entry.headers = headers;
        }
    } else {
        entry.command = String(input.command || "").trim();
        const args = (input.args ?? []).map((item) => String(item)).filter((item) => item.length > 0);
        if (args.length) {
            entry.args = args;
        }
        const env = cleanStringMap(input.env);
        if (Object.keys(env).length) {
            entry.env = env;
        }
    }

    const enabled = input.enabled !== undefined
        ? input.enabled
        : previous.disabled !== true;
    entry.disabled = !enabled;

    servers[name] = entry;
    root.mcpServers = servers;
    await writeJsonRecord(filePath, root);
}

/** Enables or disables an MCP server in `mcp_config.json`. */
export async function toggleMcpServer(
    scope: ExtensionScope,
    name: string,
    enabled: boolean,
    paths?: ExtensionPaths,
): Promise<void> {
    const loc = resolveExtensionLocations(paths);
    const filePath = mcpPathForScope(loc, scope);
    const root = await readJsonRecord(filePath);
    const servers = { ...asRecord(root.mcpServers) };
    if (!Object.prototype.hasOwnProperty.call(servers, name)) {
        throw new Error(`未找到 MCP 服务器「${name}」`);
    }
    const entry = { ...asRecord(servers[name]), disabled: !enabled };
    servers[name] = entry;
    root.mcpServers = servers;
    await writeJsonRecord(filePath, root);
}

/** Removes an MCP server entry from `mcp_config.json`. */
export async function deleteMcpServer(
    scope: ExtensionScope,
    name: string,
    paths?: ExtensionPaths,
): Promise<void> {
    const loc = resolveExtensionLocations(paths);
    const filePath = mcpPathForScope(loc, scope);
    const root = await readJsonRecord(filePath);
    const servers = { ...asRecord(root.mcpServers) };
    if (!Object.prototype.hasOwnProperty.call(servers, name)) {
        return;
    }
    delete servers[name];
    root.mcpServers = servers;
    await writeJsonRecord(filePath, root);
}

/** Converts enabled workspace MCP servers into ACP `session/new` and `session/resume` payload items. */
export async function loadWorkspaceAcpMcpServers(paths?: ExtensionPaths): Promise<AcpMcpServerPayload[]> {
    const loc = resolveExtensionLocations(paths);
    if (!loc.workspaceMcpPath) {
        return [];
    }
    const servers = await readMcpConfigFile(loc.workspaceMcpPath, "workspace");
    return toAcpMcpServers(servers.filter((item) => item.enabled));
}

export function toAcpMcpServers(servers: readonly McpServerView[]): AcpMcpServerPayload[] {
    const out: AcpMcpServerPayload[] = [];
    for (const item of servers) {
        if (!item.enabled) {
            continue;
        }
        if (item.transport === "http") {
            if (!item.url) {
                continue;
            }
            out.push({
                type: "http",
                name: item.name,
                url: item.url,
                headers: Object.entries(item.headers ?? {}).map(([name, value]) => ({ name, value })),
            });
            continue;
        }
        if (!item.command) {
            continue;
        }
        out.push({
            name: item.name,
            command: item.command,
            args: item.args ?? [],
            env: Object.entries(item.env ?? {}).map(([name, value]) => ({ name, value })),
        });
    }
    return out;
}

/** Normalizes a Skill name into lowercase kebab-case. */
export function normalizeSkillName(raw: string): string {
    return String(raw || "")
        .trim()
        .toLowerCase()
        .replace(/[\s_]+/g, "-")
        .replace(/[^a-z0-9-]/g, "")
        .replace(/-{2,}/g, "-")
        .replace(/^-+|-+$/g, "");
}

/** Parses YAML frontmatter (`name`, `description`) and markdown body from a `SKILL.md` file. */
export function parseSkillMarkdown(raw: string): { name: string; description: string; body: string } {
    const text = String(raw || "").replace(/\r\n?/g, "\n");
    const match = /^---\n([\s\S]*?)\n---(?:\n([\s\S]*))?$/.exec(text);
    if (!match) {
        return { name: "", description: "", body: text.trim() };
    }
    const fmLines = match[1].split("\n");
    const body = (match[2] ?? "").replace(/^\n+/, "");
    const fields = parseFrontmatterFields(fmLines);
    return {
        name: fields.name || "",
        description: fields.description || "",
        body,
    };
}

/** Serializes a Skill into valid `SKILL.md` content with YAML frontmatter. */
export function buildSkillMarkdown(name: string, description: string, body: string): string {
    const cleanName = normalizeSkillName(name) || name.trim();
    const cleanDesc = String(description || "").replace(/\r\n?/g, "\n").trim();
    const cleanBody = String(body || "").replace(/\r\n?/g, "\n").replace(/^\n+/, "").trimEnd();
    const lines = ["---", `name: ${cleanName}`];
    if (cleanDesc.includes("\n") || cleanDesc.length > 80 || /[:#"'{}[\],&*!|>%@`]/.test(cleanDesc)) {
        lines.push("description: >-");
        for (const line of cleanDesc.split("\n")) {
            lines.push(`  ${line}`);
        }
    } else {
        lines.push(`description: ${cleanDesc}`);
    }
    lines.push("---", "");
    if (cleanBody) {
        lines.push(cleanBody, "");
    }
    return lines.join("\n");
}

/** Discovers all Skills from workspace, global, declared `skills.json`, and builtin locations. */
export async function discoverSkills(paths?: ExtensionPaths): Promise<SkillView[]> {
    const loc = resolveExtensionLocations(paths);
    const found: SkillView[] = [];
    const seenDirs = new Set<string>();

    const addFromDir = async (
        rootDir: string,
        scope: SkillView["scope"],
        sourceLabel: string,
        editable: boolean,
        toggleable: boolean,
        includeOnly?: string[],
        exclude?: string[],
    ): Promise<void> => {
        const entries = await scanSkillsDirectory(rootDir, scope, sourceLabel, editable, toggleable);
        for (const item of entries) {
            if (includeOnly?.length && !matchesPatternList(path.basename(item.dirPath), includeOnly)) {
                continue;
            }
            if (exclude?.length && matchesPatternList(path.basename(item.dirPath), exclude)) {
                continue;
            }
            const key = path.resolve(item.dirPath).toLowerCase();
            if (seenDirs.has(key)) {
                continue;
            }
            seenDirs.add(key);
            found.push(item);
        }
    };

    const addFromJsonConfig = async (
        configFile: string,
        baseDir: string,
        scope: SkillView["scope"],
    ): Promise<void> => {
        let cfg: Record<string, unknown>;
        try {
            cfg = await readJsonRecord(configFile);
        } catch {
            return;
        }
        const topExclude = readStringArray(cfg.exclude);
        const entries = Array.isArray(cfg.entries) ? cfg.entries : [];
        for (const rawEntry of entries) {
            const entry = asRecord(rawEntry);
            const rawPath = typeof entry.path === "string" ? entry.path.trim() : "";
            if (!rawPath) {
                continue;
            }
            const targetDir = resolveCustomSkillPath(rawPath, loc.homeDir, baseDir);
            const entryExclude = [...topExclude, ...readStringArray(entry.exclude)];
            const includeOnly = readStringArray(entry.include_only);
            await addFromDir(
                targetDir,
                scope,
                `skills.json (${rawPath})`,
                false,
                false,
                includeOnly,
                entryExclude,
            );
        }
    };

    for (const root of loc.workspaceRoots) {
        for (const dot of WORKSPACE_DOT_DIRS) {
            const skillsDir = path.join(root, dot, "skills");
            await addFromDir(skillsDir, "workspace", `${dot}/skills`, true, true);
            const cfgFile = path.join(root, dot, "skills.json");
            await addFromJsonConfig(cfgFile, root, "custom");
        }
    }

    await addFromDir(loc.globalSkillsDir, "global", "~/.agents/skills", true, true);
    await addFromDir(loc.globalConfigSkillsDir, "global", "~/.gemini/config/skills", true, true);
    await addFromDir(loc.globalLegacySkillsDir, "global", "~/.gemini/antigravity/skills", true, true);
    await addFromJsonConfig(path.join(loc.homeDir, ".gemini", "config", "skills.json"), loc.homeDir, "custom");
    await addFromDir(loc.builtinSkillsDir, "builtin", "内置", false, false);

    const order: Record<SkillView["scope"], number> = {
        workspace: 0,
        global: 1,
        custom: 2,
        builtin: 3,
    };
    return found.sort((a, b) => {
        if (order[a.scope] !== order[b.scope]) {
            return order[a.scope] - order[b.scope];
        }
        return a.name.localeCompare(b.name);
    });
}

/** Reads the parsed details and markdown body of a Skill by its ID. */
export async function readSkillDetail(
    id: string,
    paths?: ExtensionPaths,
): Promise<{ id: string; name: string; description: string; content: string; scope: ExtensionScope }> {
    const skills = await discoverSkills(paths);
    const skill = skills.find((item) => item.id === id);
    if (!skill) {
        throw new Error("未找到指定的 Skill");
    }
    const raw = await fs.readFile(skill.filePath, "utf8");
    const parsed = parseSkillMarkdown(raw);
    return {
        id: skill.id,
        name: parsed.name || skill.name,
        description: parsed.description || skill.description,
        content: parsed.body,
        scope: skill.scope === "workspace" ? "workspace" : "global",
    };
}

/** Creates or updates a Skill in the workspace or global skills directory. */
export async function saveSkill(input: SkillInput, paths?: ExtensionPaths): Promise<SkillView> {
    const loc = resolveExtensionLocations(paths);
    const name = normalizeSkillName(input.name);
    if (!name) {
        throw new Error("Skill 名称仅支持小写字母、数字和连字符（如 code-review）");
    }
    const description = String(input.description || "").trim();
    if (!description) {
        throw new Error("请填写 Skill 触发描述（description），以便 Agent 识别何时使用");
    }
    const targetRoot = input.scope === "workspace" ? loc.workspaceSkillsDir : loc.globalSkillsDir;
    if (!targetRoot) {
        throw new Error("当前未打开工作区，无法创建工作区级 Skill");
    }

    const markdown = buildSkillMarkdown(name, description, input.content);
    if (input.originalId) {
        const existingSkills = await discoverSkills(paths);
        const existing = existingSkills.find((item) => item.id === input.originalId);
        if (!existing) {
            throw new Error("要编辑的 Skill 不存在");
        }
        if (!existing.editable) {
            throw new Error("内置或只读外部 Skill 不支持直接修改");
        }
        const parentRoot = path.dirname(existing.dirPath);
        const nextDir = path.join(parentRoot, name);
        const fileName = existing.enabled ? SKILL_FILE : SKILL_DISABLED_FILE;
        if (path.resolve(nextDir).toLowerCase() !== path.resolve(existing.dirPath).toLowerCase()) {
            if (await exists(nextDir)) {
                throw new Error(`已存在名为「${name}」的 Skill`);
            }
            await fs.rename(existing.dirPath, nextDir);
        }
        const targetFile = path.join(nextDir, fileName);
        await fs.writeFile(targetFile, markdown, "utf8");
        const refreshed = await discoverSkills(paths);
        const updated = refreshed.find((item) => path.resolve(item.dirPath).toLowerCase() === path.resolve(nextDir).toLowerCase());
        if (updated) {
            return updated;
        }
        return { ...existing, name, description, dirPath: nextDir, filePath: targetFile };
    }

    const skillDir = path.join(targetRoot, name);
    if (await exists(skillDir)) {
        throw new Error(`该目录中已存在 Skill「${name}」`);
    }
    await fs.mkdir(skillDir, { recursive: true });
    const filePath = path.join(skillDir, SKILL_FILE);
    await fs.writeFile(filePath, markdown, "utf8");
    const refreshed = await discoverSkills(paths);
    const created = refreshed.find((item) => path.resolve(item.dirPath).toLowerCase() === path.resolve(skillDir).toLowerCase());
    if (created) {
        return created;
    }
    return {
        id: filePath,
        name,
        description,
        scope: input.scope,
        sourceLabel: input.scope === "workspace" ? ".agents/skills" : "~/.agents/skills",
        enabled: true,
        editable: true,
        toggleable: true,
        filePath,
        dirPath: skillDir,
        sizeBytes: Buffer.byteLength(markdown, "utf8"),
    };
}

/** Enables or disables a Skill by renaming `SKILL.md` <-> `SKILL.md.disabled`. */
export async function toggleSkill(id: string, enabled: boolean, paths?: ExtensionPaths): Promise<void> {
    const skills = await discoverSkills(paths);
    const skill = skills.find((item) => item.id === id);
    if (!skill) {
        throw new Error("未找到指定的 Skill");
    }
    if (!skill.toggleable) {
        throw new Error("该来源的 Skill 不支持在此直接开关");
    }
    const activePath = path.join(skill.dirPath, SKILL_FILE);
    const disabledPath = path.join(skill.dirPath, SKILL_DISABLED_FILE);
    if (enabled) {
        if (await exists(disabledPath) && !(await exists(activePath))) {
            await fs.rename(disabledPath, activePath);
        }
    } else if (await exists(activePath)) {
        await fs.rename(activePath, disabledPath);
    }
}

/** Deletes an editable Skill directory. Builtin or custom `skills.json` skills are protected. */
export async function deleteSkill(id: string, paths?: ExtensionPaths): Promise<void> {
    const loc = resolveExtensionLocations(paths);
    const skills = await discoverSkills(paths);
    const skill = skills.find((item) => item.id === id);
    if (!skill) {
        return;
    }
    if (!skill.editable) {
        throw new Error("内置或外部引用 Skill 不支持删除");
    }
    const allowedRoots = [
        loc.globalSkillsDir,
        loc.globalConfigSkillsDir,
        loc.globalLegacySkillsDir,
        ...loc.workspaceRoots.flatMap((root) => WORKSPACE_DOT_DIRS.map((dot) => path.join(root, dot, "skills"))),
    ];
    const resolvedDir = path.resolve(skill.dirPath);
    const insideAllowed = allowedRoots.some((root) => {
        const rel = path.relative(path.resolve(root), resolvedDir);
        return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
    });
    if (!insideAllowed) {
        throw new Error("Skill 路径不在可管理目录内，已拒绝删除");
    }
    await fs.rm(resolvedDir, { recursive: true, force: true });
}

/** Ensures a JSON config file exists on disk so users can open and edit it directly. */
export async function ensureConfigFile(filePath: string, initialContent: string): Promise<void> {
    if (await exists(filePath)) {
        return;
    }
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, initialContent, "utf8");
}

function mcpPathForScope(loc: ResolvedExtensionLocations, scope: ExtensionScope): string {
    if (scope === "workspace") {
        if (!loc.workspaceMcpPath) {
            throw new Error("当前未打开工作区，无法修改工作区级 MCP 配置");
        }
        return loc.workspaceMcpPath;
    }
    return loc.globalMcpPath;
}

async function scanSkillsDirectory(
    rootDir: string,
    scope: SkillView["scope"],
    sourceLabel: string,
    editable: boolean,
    toggleable: boolean,
): Promise<SkillView[]> {
    let entries;
    try {
        entries = await fs.readdir(rootDir, { withFileTypes: true });
    } catch {
        return [];
    }
    const list: SkillView[] = [];
    for (const entry of entries) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) {
            continue;
        }
        const dirPath = path.join(rootDir, entry.name);
        try {
            const stat = await fs.stat(dirPath);
            if (!stat.isDirectory()) {
                continue;
            }
        } catch {
            continue;
        }
        const activeFile = path.join(dirPath, SKILL_FILE);
        const disabledFile = path.join(dirPath, SKILL_DISABLED_FILE);
        const hasActive = await exists(activeFile);
        const hasDisabled = !hasActive && await exists(disabledFile);
        if (!hasActive && !hasDisabled) {
            continue;
        }
        const filePath = hasActive ? activeFile : disabledFile;
        let name = entry.name;
        let description = "";
        let sizeBytes: number | undefined;
        try {
            const raw = await fs.readFile(filePath, "utf8");
            sizeBytes = Buffer.byteLength(raw, "utf8");
            const parsed = parseSkillMarkdown(raw);
            if (parsed.name) {
                name = parsed.name;
            }
            description = parsed.description;
        } catch {
            // Keep folder fallback if unreadable
        }
        const extras: string[] = [];
        for (const extra of SKILL_EXTRA_DIRS) {
            if (await exists(path.join(dirPath, extra))) {
                extras.push(extra);
            }
        }
        list.push({
            id: path.resolve(dirPath),
            name,
            description,
            scope,
            sourceLabel,
            enabled: hasActive,
            editable,
            toggleable,
            filePath,
            dirPath,
            sizeBytes,
            extras: extras.length ? extras : undefined,
        });
    }
    return list;
}

function parseFrontmatterFields(lines: string[]): Record<string, string> {
    const out: Record<string, string> = {};
    let currentKey = "";
    let blockStyle: ">" | "|" | "" = "";
    let blockLines: string[] = [];
    let blockIndent = -1;

    const flushBlock = (): void => {
        if (!currentKey) {
            return;
        }
        if (blockStyle) {
            const joined = blockStyle === ">"
                ? foldYamlLines(blockLines)
                : blockLines.join("\n").trim();
            out[currentKey] = joined;
        }
        currentKey = "";
        blockStyle = "";
        blockLines = [];
        blockIndent = -1;
    };

    for (const line of lines) {
        if (blockStyle) {
            if (!line.trim()) {
                blockLines.push("");
                continue;
            }
            const indent = line.match(/^\s*/)?.[0].length ?? 0;
            if (indent > 0 && (blockIndent < 0 || indent >= blockIndent)) {
                if (blockIndent < 0) {
                    blockIndent = indent;
                }
                blockLines.push(line.slice(blockIndent));
                continue;
            }
            flushBlock();
        }

        const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
        if (!kv) {
            continue;
        }
        const key = kv[1];
        const rest = kv[2].trim();
        if (rest === ">" || rest === ">-" || rest === "|" || rest === "|-") {
            currentKey = key;
            blockStyle = rest.startsWith(">") ? ">" : "|";
            blockLines = [];
            blockIndent = -1;
            continue;
        }
        out[key] = unquoteYaml(rest);
    }
    flushBlock();
    return out;
}

function foldYamlLines(lines: string[]): string {
    const paragraphs: string[] = [];
    let current: string[] = [];
    for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) {
            if (current.length) {
                paragraphs.push(current.join(" "));
                current = [];
            }
        } else {
            current.push(trimmed);
        }
    }
    if (current.length) {
        paragraphs.push(current.join(" "));
    }
    return paragraphs.join("\n").trim();
}

function unquoteYaml(value: string): string {
    if (
        (value.startsWith('"') && value.endsWith('"') && value.length >= 2)
        || (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
        return value.slice(1, -1);
    }
    return value;
}

function resolveCustomSkillPath(rawPath: string, homeDir: string, baseDir: string): string {
    if (rawPath === "~" || rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
        return path.join(homeDir, rawPath.slice(2));
    }
    if (path.isAbsolute(rawPath)) {
        return rawPath;
    }
    return path.resolve(baseDir, rawPath);
}

function matchesPatternList(name: string, patterns: readonly string[]): boolean {
    return patterns.some((pattern) => {
        if (pattern === name) {
            return true;
        }
        try {
            return new RegExp(`^(?:${pattern})$`).test(name);
        } catch {
            return false;
        }
    });
}

function readStringArray(value: unknown): string[] {
    return Array.isArray(value)
        ? value.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        : [];
}

function readStringMap(value: unknown): Record<string, string> {
    const record = asRecord(value);
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(record)) {
        if (k && v !== undefined && v !== null) {
            out[k] = String(v);
        }
    }
    return out;
}

function cleanStringMap(value: Record<string, string> | undefined): Record<string, string> {
    if (!value) {
        return {};
    }
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(value)) {
        const key = k.trim();
        if (key) {
            out[key] = String(v ?? "");
        }
    }
    return out;
}

function firstString(...values: unknown[]): string | undefined {
    for (const value of values) {
        if (typeof value === "string" && value.trim()) {
            return value.trim();
        }
    }
    return undefined;
}

async function readJsonRecord(filePath: string): Promise<Record<string, unknown>> {
    try {
        const raw = await fs.readFile(filePath, "utf8");
        return { ...asRecord(JSON.parse(raw)) };
    } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
            return {};
        }
        if (error instanceof SyntaxError) {
            throw new Error(`配置文件 JSON 格式有误 (${path.basename(filePath)})：${errorMessage(error)}`);
        }
        throw error;
    }
}

async function writeJsonRecord(filePath: string, data: Record<string, unknown>): Promise<void> {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

async function exists(target: string): Promise<boolean> {
    try {
        await fs.access(target);
        return true;
    } catch {
        return false;
    }
}
