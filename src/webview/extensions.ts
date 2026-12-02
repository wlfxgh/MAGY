import { ICON_CLOSE, ICON_DELETE, ICON_EDIT, ICON_EXTERNAL, ICON_PLUS, ICON_REFRESH, ICON_SEARCH } from "./icons";
import type {
    ExtensionScope,
    ExtensionsStateView,
    McpServerView,
    McpTransport,
    SkillView,
    UiState,
    VsCodeApi,
} from "./types";

export interface ExtensionsContext {
    ui: UiState;
    extensionsEl: HTMLElement | null;
    extensionsButton: HTMLElement | null;
    vscode: VsCodeApi;
    setExtensionsOpen: (open: boolean, tab?: "mcp" | "skills") => void;
}

interface McpDraft {
    originalName?: string;
    scope: ExtensionScope;
    name: string;
    transport: McpTransport;
    command: string;
    argsText: string;
    envText: string;
    url: string;
    headersText: string;
    enabled: boolean;
}

interface SkillDraft {
    originalId?: string;
    scope: ExtensionScope;
    name: string;
    description: string;
    content: string;
}

let mcpDraft: McpDraft | null = null;
let skillDraft: SkillDraft | null = null;
let formError = "";
let confirmDeleteKey = "";
let feedbackMessage: { ok: boolean; text: string } | null = null;
let feedbackTimer = 0;
let lastFormRenderKey = "";

const SKILL_STARTER_BODY = [
    "# 技能说明",
    "",
    "简要描述该技能的目标与适用场景。",
    "",
    "## 执行步骤",
    "",
    "1. 检查相关文件或上下文。",
    "2. 按约定流程完成操作并验证结果。",
].join("\n");

/** Handles host feedback or detail payload for the MCP & Skills panel. */
export function handleExtensionsHostMessage(
    ctx: ExtensionsContext,
    message: { type: "skillDetail"; id: string; name: string; description: string; content: string; scope: ExtensionScope }
        | { type: "extensionActionResult"; ok: boolean; kind: "mcp" | "skill"; message?: string },
): void {
    if (message.type === "skillDetail") {
        formError = "";
        confirmDeleteKey = "";
        skillDraft = {
            originalId: message.id,
            scope: message.scope,
            name: message.name,
            description: message.description,
            content: message.content,
        };
        ctx.ui.extensionsTab = "skills";
        ctx.ui.extensionsSignature = "";
        renderExtensions(ctx);
        return;
    }

    if (message.ok) {
        formError = "";
        if (message.kind === "mcp") {
            mcpDraft = null;
        } else {
            skillDraft = null;
        }
        if (message.message) {
            showFeedback(ctx, true, message.message);
        }
    } else if (message.message) {
        if ((message.kind === "mcp" && mcpDraft) || (message.kind === "skill" && skillDraft)) {
            formError = message.message;
        } else {
            showFeedback(ctx, false, message.message);
        }
    }
    ctx.ui.extensionsSignature = "";
    renderExtensions(ctx);
}

/** Resets transient form/confirm state when closing or switching tabs. */
export function resetExtensionsTransientState(): void {
    mcpDraft = null;
    skillDraft = null;
    formError = "";
    confirmDeleteKey = "";
}

/** Renders the MCP & Skills configuration panel. */
export function renderExtensions(ctx: ExtensionsContext): void {
    const { ui, extensionsEl, extensionsButton, vscode, setExtensionsOpen } = ctx;
    if (extensionsButton) {
        extensionsButton.classList.toggle("active", ui.extensionsOpen);
        extensionsButton.setAttribute("aria-pressed", ui.extensionsOpen ? "true" : "false");
    }
    if (!extensionsEl) {
        return;
    }
    extensionsEl.hidden = !ui.extensionsOpen;
    if (!ui.extensionsOpen) {
        ui.extensionsSignature = "";
        confirmDeleteKey = "";
        lastFormRenderKey = "";
        return;
    }

    const ext = currentExtensions(ui);
    const signature = JSON.stringify([
        ui.extensionsTab,
        ui.skillsQuery,
        ext,
        mcpDraft ? [mcpDraft.originalName ?? "", mcpDraft.scope, mcpDraft.transport] : null,
        skillDraft ? [skillDraft.originalId ?? "", skillDraft.scope] : null,
        formError,
        confirmDeleteKey,
        feedbackMessage,
    ]);

    if (signature === ui.extensionsSignature && extensionsEl.querySelector(".ext-shell")) {
        return;
    }
    const prevBody = extensionsEl.querySelector<HTMLElement>(".ext-body");
    const prevScrollTop = prevBody ? prevBody.scrollTop : 0;
    ui.extensionsSignature = signature;

    if (!extensionsEl.querySelector(".ext-shell")) {
        extensionsEl.replaceChildren();
        const shell = document.createElement("div");
        shell.className = "ext-shell";

        const head = document.createElement("div");
        head.className = "ext-head";
        const headLeft = document.createElement("div");
        headLeft.className = "ext-head-left";
        const title = document.createElement("span");
        title.className = "ext-head-title";
        title.textContent = "MCP 与 Skills";
        const badge = document.createElement("span");
        badge.className = "ext-feedback";
        badge.hidden = true;
        headLeft.append(title, badge);

        const headActions = document.createElement("div");
        headActions.className = "ext-head-actions";
        const refreshBtn = document.createElement("button");
        refreshBtn.type = "button";
        refreshBtn.className = "history-head-btn ext-refresh-btn";
        refreshBtn.title = "重新扫描本地配置";
        refreshBtn.setAttribute("aria-label", "重新扫描本地配置");
        refreshBtn.setAttribute("aria-busy", "false");
        refreshBtn.innerHTML = `${ICON_REFRESH}<span>刷新</span>`;
        refreshBtn.addEventListener("click", () => {
            vscode.postMessage({ type: "refreshExtensions" });
        });
        const closeBtn = document.createElement("button");
        closeBtn.type = "button";
        closeBtn.className = "history-close-btn";
        closeBtn.title = "关闭 (Esc)";
        closeBtn.setAttribute("aria-label", "关闭扩展面板");
        closeBtn.innerHTML = ICON_CLOSE;
        closeBtn.addEventListener("click", () => setExtensionsOpen(false));
        headActions.append(refreshBtn, closeBtn);
        head.append(headLeft, headActions);

        const tabs = document.createElement("div");
        tabs.className = "ext-tabs";
        tabs.setAttribute("role", "tablist");
        const mcpTab = document.createElement("button");
        mcpTab.type = "button";
        mcpTab.className = "ext-tab";
        mcpTab.dataset.tab = "mcp";
        mcpTab.setAttribute("role", "tab");
        mcpTab.setAttribute("aria-controls", "extensions-body");
        mcpTab.addEventListener("click", () => {
            if (ui.extensionsTab !== "mcp") {
                ui.extensionsTab = "mcp";
                formError = "";
                confirmDeleteKey = "";
                ui.extensionsSignature = "";
                renderExtensions(ctx);
            }
        });
        const skillTab = document.createElement("button");
        skillTab.type = "button";
        skillTab.className = "ext-tab";
        skillTab.dataset.tab = "skills";
        skillTab.setAttribute("role", "tab");
        skillTab.setAttribute("aria-controls", "extensions-body");
        skillTab.addEventListener("click", () => {
            if (ui.extensionsTab !== "skills") {
                ui.extensionsTab = "skills";
                formError = "";
                confirmDeleteKey = "";
                ui.extensionsSignature = "";
                renderExtensions(ctx);
            }
        });
        tabs.append(mcpTab, skillTab);

        const body = document.createElement("div");
        body.className = "ext-body";
        body.id = "extensions-body";

        shell.append(head, tabs, body);
        extensionsEl.append(shell);
    }

    const refreshBtn = extensionsEl.querySelector<HTMLButtonElement>(".ext-refresh-btn");
    if (refreshBtn) {
        refreshBtn.disabled = Boolean(ext.loading);
        refreshBtn.classList.toggle("spinning", Boolean(ext.loading));
        refreshBtn.setAttribute("aria-busy", ext.loading ? "true" : "false");
    }

    const feedbackEl = extensionsEl.querySelector<HTMLElement>(".ext-feedback");
    if (feedbackEl) {
        if (feedbackMessage) {
            feedbackEl.hidden = false;
            feedbackEl.textContent = feedbackMessage.text;
            feedbackEl.classList.toggle("error", !feedbackMessage.ok);
        } else {
            feedbackEl.hidden = true;
            feedbackEl.textContent = "";
        }
    }

    const mcpTabEl = extensionsEl.querySelector<HTMLButtonElement>('.ext-tab[data-tab="mcp"]');
    const skillTabEl = extensionsEl.querySelector<HTMLButtonElement>('.ext-tab[data-tab="skills"]');
    if (mcpTabEl) {
        mcpTabEl.classList.toggle("active", ui.extensionsTab === "mcp");
        mcpTabEl.setAttribute("aria-selected", ui.extensionsTab === "mcp" ? "true" : "false");
        mcpTabEl.textContent = `MCP 服务器 (${ext.mcpServers.length})`;
    }
    if (skillTabEl) {
        skillTabEl.classList.toggle("active", ui.extensionsTab === "skills");
        skillTabEl.setAttribute("aria-selected", ui.extensionsTab === "skills" ? "true" : "false");
        skillTabEl.textContent = `Skills 技能 (${ext.skills.length})`;
    }

    const body = extensionsEl.querySelector<HTMLElement>(".ext-body");
    if (!body) {
        return;
    }

    // Preserve active input focus when user is typing in a form or search input and no structural form change occurred
    const formRenderKey = JSON.stringify([
        ui.extensionsTab,
        mcpDraft ? [mcpDraft.originalName ?? "", mcpDraft.scope, mcpDraft.transport] : null,
        skillDraft ? [skillDraft.originalId ?? "", skillDraft.scope] : null,
        formError,
    ]);
    const activeEl = document.activeElement;
    const isTypingInput = activeEl instanceof HTMLInputElement
        || activeEl instanceof HTMLTextAreaElement
        || activeEl instanceof HTMLSelectElement;
    if (isTypingInput && body.contains(activeEl) && formRenderKey === lastFormRenderKey) {
        return;
    }
    lastFormRenderKey = formRenderKey;

    body.replaceChildren();
    if (ext.error) {
        const err = document.createElement("div");
        err.className = "ext-error";
        err.textContent = ext.error;
        body.append(err);
    }

    if (ui.extensionsTab === "mcp") {
        renderMcpTab(ctx, body, ext);
    } else {
        renderSkillsTab(ctx, body, ext);
    }

    if (prevScrollTop > 0) {
        body.scrollTop = prevScrollTop;
    }
}

function renderMcpTab(ctx: ExtensionsContext, body: HTMLElement, ext: ExtensionsStateView): void {
    const { vscode } = ctx;
    const toolbar = document.createElement("div");
    toolbar.className = "ext-toolbar";

    const addBtn = document.createElement("button");
    addBtn.type = "button";
    addBtn.className = "settings-mini-btn primary ext-add-btn";
    addBtn.innerHTML = `${ICON_PLUS}<span>添加 MCP</span>`;
    addBtn.addEventListener("click", () => {
        formError = "";
        confirmDeleteKey = "";
        mcpDraft = {
            scope: ext.hasWorkspace ? "workspace" : "global",
            name: "",
            transport: "stdio",
            command: "",
            argsText: "",
            envText: "",
            url: "",
            headersText: "",
            enabled: true,
        };
        ctx.ui.extensionsSignature = "";
        renderExtensions(ctx);
    });

    const openGlobalBtn = document.createElement("button");
    openGlobalBtn.type = "button";
    openGlobalBtn.className = "settings-mini-btn ghost ext-link-btn";
    openGlobalBtn.setAttribute("aria-label", "打开全局 MCP JSON");
    openGlobalBtn.innerHTML = `${ICON_EXTERNAL}<span>全局 JSON</span>`;
    openGlobalBtn.title = ext.globalMcpPath;
    openGlobalBtn.addEventListener("click", () => {
        vscode.postMessage({ type: "openMcpConfig", scope: "global" });
    });

    const openWsBtn = document.createElement("button");
    openWsBtn.type = "button";
    openWsBtn.className = "settings-mini-btn ghost ext-link-btn";
    openWsBtn.setAttribute("aria-label", "打开工作区 MCP JSON");
    openWsBtn.innerHTML = `${ICON_EXTERNAL}<span>工作区 JSON</span>`;
    openWsBtn.disabled = !ext.hasWorkspace;
    openWsBtn.title = ext.workspaceMcpPath || "打开工作区后可配置工作区级 MCP";
    openWsBtn.addEventListener("click", () => {
        vscode.postMessage({ type: "openMcpConfig", scope: "workspace" });
    });

    toolbar.append(addBtn, openGlobalBtn, openWsBtn);
    body.append(toolbar);

    if (mcpDraft) {
        body.append(renderMcpForm(ctx, ext, mcpDraft));
    }

    const wsServers = ext.mcpServers.filter((item) => item.scope === "workspace");
    const globalServers = ext.mcpServers.filter((item) => item.scope === "global");
    const enabledWs = wsServers.filter((item) => item.enabled).length;
    const enabledGlobal = globalServers.filter((item) => item.enabled).length;
    const totalEnabledMcp = enabledWs + enabledGlobal;
    if (totalEnabledMcp > 0) {
        const hint = enabledGlobal >= 4
            ? `已启用 ${totalEnabledMcp} 个 MCP（全局 ${enabledGlobal} / 工作区 ${enabledWs}）。全局 MCP 工具列表会在每次新对话注入基础上下文，当前项目用不到的建议先关闭。`
            : `已启用 ${totalEnabledMcp} 个 MCP（全局 ${enabledGlobal} / 工作区 ${enabledWs}），停用无需使用的服务可减少基础上下文占用。`;
        body.append(makeContextHintBar(hint, enabledGlobal >= 4));
    }

    if (!ext.mcpServers.length && !mcpDraft) {
        const empty = document.createElement("div");
        empty.className = "ext-empty";
        empty.innerHTML = '<div class="ext-empty-title">暂无已配置的 MCP 服务器</div><div class="ext-empty-note">点击上方「添加 MCP」可配置本地 stdio 命令或远程 HTTP 服务；也可直接编辑全局或工作区 JSON。</div>';
        body.append(empty);
        return;
    }

    if (wsServers.length || ext.hasWorkspace) {
        body.append(renderMcpGroup(ctx, "工作区 MCP (.agents/mcp_config.json)", wsServers, ext.hasWorkspace ? "当前工作区尚未配置专属 MCP" : ""));
    }
    body.append(renderMcpGroup(ctx, "全局 MCP (~/.gemini/config/mcp_config.json)", globalServers, "暂无全局 MCP"));
}

function renderMcpGroup(
    ctx: ExtensionsContext,
    titleText: string,
    servers: McpServerView[],
    emptyText: string,
): HTMLElement {
    const group = document.createElement("div");
    group.className = "ext-group";
    const head = document.createElement("div");
    head.className = "ext-group-title";
    head.textContent = titleText;
    group.append(head);

    if (!servers.length) {
        const note = document.createElement("div");
        note.className = "ext-group-empty";
        note.textContent = emptyText;
        group.append(note);
        return group;
    }

    for (const server of servers) {
        const row = document.createElement("div");
        row.className = `ext-row${server.enabled ? "" : " disabled"}`;

        const top = document.createElement("div");
        top.className = "ext-row-top";

        const info = document.createElement("div");
        info.className = "ext-row-info";

        const titleRow = document.createElement("div");
        titleRow.className = "ext-row-title-row";
        const name = document.createElement("span");
        name.className = "ext-row-name";
        name.textContent = server.name;
        const badge = document.createElement("span");
        badge.className = "ext-tag";
        badge.textContent = server.transport.toUpperCase();
        titleRow.append(name, badge);

        const summary = document.createElement("div");
        summary.className = "ext-row-sub";
        const detailText = server.transport === "http"
            ? (server.url || "")
            : [server.command, ...(server.args ?? [])].filter(Boolean).join(" ");
        summary.textContent = detailText;
        summary.title = detailText;
        info.append(titleRow, summary);

        const controls = document.createElement("div");
        controls.className = "ext-row-controls";

        const toggleLabel = document.createElement("label");
        toggleLabel.className = "ext-switch-wrap";
        toggleLabel.title = server.enabled ? "点击禁用" : "点击启用";
        const checkbox = document.createElement("input");
        checkbox.type = "checkbox";
        checkbox.checked = server.enabled;
        checkbox.addEventListener("change", () => {
            ctx.vscode.postMessage({
                type: "toggleMcpServer",
                scope: server.scope,
                name: server.name,
                enabled: checkbox.checked,
            });
        });
        const track = document.createElement("span");
        track.className = "settings-switch";
        toggleLabel.append(checkbox, track);

        const editBtn = document.createElement("button");
        editBtn.type = "button";
        editBtn.className = "ext-icon-btn";
        editBtn.title = `编辑 MCP ${server.name}`;
        editBtn.setAttribute("aria-label", `编辑 MCP ${server.name}`);
        editBtn.innerHTML = ICON_EDIT;
        editBtn.addEventListener("click", () => {
            formError = "";
            confirmDeleteKey = "";
            mcpDraft = {
                originalName: server.name,
                scope: server.scope,
                name: server.name,
                transport: server.transport,
                command: server.command || "",
                argsText: formatCommandArgs(server.args ?? []),
                envText: formatKeyValueLines(server.env, "="),
                url: server.url || "",
                headersText: formatKeyValueLines(server.headers, ": "),
                enabled: server.enabled,
            };
            ctx.ui.extensionsSignature = "";
            renderExtensions(ctx);
        });

        const delKey = `mcp:${server.id}`;
        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = `ext-del-btn${confirmDeleteKey === delKey ? " confirming" : ""}`;
        delBtn.title = confirmDeleteKey === delKey ? "再次点击确认删除" : "删除 MCP";
        delBtn.setAttribute("aria-label", confirmDeleteKey === delKey ? `确认删除 MCP ${server.name}` : `删除 MCP ${server.name}`);
        if (confirmDeleteKey === delKey) {
            delBtn.textContent = "确认删除";
        } else {
            delBtn.innerHTML = ICON_DELETE;
        }
        delBtn.addEventListener("click", () => {
            if (confirmDeleteKey === delKey) {
                confirmDeleteKey = "";
                ctx.vscode.postMessage({ type: "deleteMcpServer", scope: server.scope, name: server.name });
            } else {
                confirmDeleteKey = delKey;
                ctx.ui.extensionsSignature = "";
                renderExtensions(ctx);
            }
        });

        controls.append(editBtn, delBtn, toggleLabel);
        top.append(info, controls);
        row.append(top);
        group.append(row);
    }
    return group;
}

function renderMcpForm(ctx: ExtensionsContext, ext: ExtensionsStateView, draft: McpDraft): HTMLElement {
    const form = document.createElement("div");
    form.className = "ext-form";

    const head = document.createElement("div");
    head.className = "ext-form-title";
    head.textContent = draft.originalName ? `编辑 MCP：${draft.originalName}` : "新增 MCP 服务器";
    form.append(head);

    if (formError) {
        const err = document.createElement("div");
        err.className = "ext-form-error";
        err.textContent = formError;
        form.append(err);
    }

    const row1 = document.createElement("div");
    row1.className = "ext-form-row-2";

    const scopeWrap = document.createElement("div");
    scopeWrap.className = "ext-field";
    const scopeLbl = document.createElement("label");
    scopeLbl.textContent = "作用域";
    const scopeSel = document.createElement("select");
    scopeSel.disabled = Boolean(draft.originalName);
    const optWs = document.createElement("option");
    optWs.value = "workspace";
    optWs.textContent = ext.hasWorkspace ? "当前工作区" : "当前工作区（未打开）";
    optWs.disabled = !ext.hasWorkspace;
    const optGlobal = document.createElement("option");
    optGlobal.value = "global";
    optGlobal.textContent = "全局 (~/.gemini)";
    scopeSel.append(optWs, optGlobal);
    scopeSel.value = draft.scope;
    scopeSel.addEventListener("change", () => {
        draft.scope = scopeSel.value === "workspace" ? "workspace" : "global";
    });
    scopeWrap.append(scopeLbl, scopeSel);

    const typeWrap = document.createElement("div");
    typeWrap.className = "ext-field";
    const typeLbl = document.createElement("label");
    typeLbl.textContent = "传输方式";
    const seg = document.createElement("div");
    seg.className = "ext-seg";
    const stdioBtn = document.createElement("button");
    stdioBtn.type = "button";
    stdioBtn.className = `ext-seg-btn${draft.transport === "stdio" ? " active" : ""}`;
    stdioBtn.textContent = "Stdio 命令";
    const httpBtn = document.createElement("button");
    httpBtn.type = "button";
    httpBtn.className = `ext-seg-btn${draft.transport === "http" ? " active" : ""}`;
    httpBtn.textContent = "HTTP 远程";
    stdioBtn.addEventListener("click", () => {
        draft.transport = "stdio";
        formError = "";
        ctx.ui.extensionsSignature = "";
        renderExtensions(ctx);
    });
    httpBtn.addEventListener("click", () => {
        draft.transport = "http";
        formError = "";
        ctx.ui.extensionsSignature = "";
        renderExtensions(ctx);
    });
    seg.append(stdioBtn, httpBtn);
    typeWrap.append(typeLbl, seg);
    row1.append(scopeWrap, typeWrap);
    form.append(row1);

    const nameField = makeTextField("名称", "如 context7、postgres、redis", draft.name, (v) => {
        draft.name = v;
    });
    form.append(nameField);

    if (draft.transport === "stdio") {
        form.append(
            makeTextField("启动命令 (command)", "如 npx、uvx、node、python", draft.command, (v) => {
                draft.command = v;
            }),
            makeTextField("参数 (args，空格或换行分隔)", "如 -y @modelcontextprotocol/server-filesystem .", draft.argsText, (v) => {
                draft.argsText = v;
            }),
            makeTextareaField("环境变量 (env，每行 KEY=VALUE，可选)", "DB_HOST=127.0.0.1\nDB_PORT=3306", draft.envText, 3, (v) => {
                draft.envText = v;
            }),
        );
    } else {
        form.append(
            makeTextField("服务 URL", "https://mcp.example.com/mcp", draft.url, (v) => {
                draft.url = v;
            }),
            makeTextareaField("请求头 (headers，每行 Key: Value，可选)", "Authorization: Bearer YOUR_TOKEN", draft.headersText, 2, (v) => {
                draft.headersText = v;
            }),
        );
    }

    const foot = document.createElement("div");
    foot.className = "ext-form-foot";
    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "settings-mini-btn ghost";
    cancelBtn.textContent = "取消";
    cancelBtn.addEventListener("click", () => {
        mcpDraft = null;
        formError = "";
        ctx.ui.extensionsSignature = "";
        renderExtensions(ctx);
    });
    const saveBtn = document.createElement("button");
    saveBtn.type = "button";
    saveBtn.className = "settings-mini-btn primary";
    saveBtn.textContent = "保存并生效";
    saveBtn.addEventListener("click", () => {
        formError = "";
        ctx.vscode.postMessage({
            type: "saveMcpServer",
            server: {
                originalName: draft.originalName,
                scope: draft.scope,
                name: draft.name.trim(),
                transport: draft.transport,
                command: draft.transport === "stdio" ? draft.command.trim() : undefined,
                args: draft.transport === "stdio" ? parseCommandArgs(draft.argsText) : undefined,
                env: draft.transport === "stdio" ? parseKeyValueLines(draft.envText, "=") : undefined,
                url: draft.transport === "http" ? draft.url.trim() : undefined,
                headers: draft.transport === "http" ? parseKeyValueLines(draft.headersText, ":") : undefined,
                enabled: draft.enabled,
            },
        });
    });
    foot.append(cancelBtn, saveBtn);
    form.append(foot);
    return form;
}

function renderSkillsTab(ctx: ExtensionsContext, body: HTMLElement, ext: ExtensionsStateView): void {
    const { ui, vscode } = ctx;
    const toolbar = document.createElement("div");
    toolbar.className = "ext-toolbar";

    const addBtn = document.createElement("button");
    addBtn.type = "button";
    addBtn.className = "settings-mini-btn primary ext-add-btn";
    addBtn.innerHTML = `${ICON_PLUS}<span>新建 Skill</span>`;
    addBtn.addEventListener("click", () => {
        formError = "";
        confirmDeleteKey = "";
        skillDraft = {
            scope: ext.hasWorkspace ? "workspace" : "global",
            name: "",
            description: "",
            content: SKILL_STARTER_BODY,
        };
        ui.extensionsSignature = "";
        renderExtensions(ctx);
    });

    const openGlobalCfg = document.createElement("button");
    openGlobalCfg.type = "button";
    openGlobalCfg.className = "settings-mini-btn ghost ext-link-btn";
    openGlobalCfg.setAttribute("aria-label", "打开全局 skills.json");
    openGlobalCfg.innerHTML = `${ICON_EXTERNAL}<span>全局 skills.json</span>`;
    openGlobalCfg.addEventListener("click", () => {
        vscode.postMessage({ type: "openSkillsConfig", scope: "global" });
    });

    const openWsCfg = document.createElement("button");
    openWsCfg.type = "button";
    openWsCfg.className = "settings-mini-btn ghost ext-link-btn";
    openWsCfg.setAttribute("aria-label", "打开工作区 skills.json");
    openWsCfg.innerHTML = `${ICON_EXTERNAL}<span>工作区 skills.json</span>`;
    openWsCfg.disabled = !ext.hasWorkspace;
    openWsCfg.addEventListener("click", () => {
        vscode.postMessage({ type: "openSkillsConfig", scope: "workspace" });
    });

    toolbar.append(addBtn, openGlobalCfg, openWsCfg);
    body.append(toolbar);

    if (skillDraft) {
        body.append(renderSkillForm(ctx, ext, skillDraft));
    }

    const enabledSkills = ext.skills.filter((item) => item.enabled);
    if (enabledSkills.length > 0) {
        const largeCount = enabledSkills.filter((item) => (item.sizeBytes ?? 0) >= 20 * 1024).length;
        const hint = largeCount > 0
            ? `已启用 ${enabledSkills.length} / ${ext.skills.length} 个 Skill（名称与描述常驻基础上下文，正文按需加载；其中 ${largeCount} 个正文超过 20 KB，触发时会占较多上下文）。`
            : `已启用 ${enabledSkills.length} / ${ext.skills.length} 个 Skill（仅名称与描述常驻基础上下文，正文仅在激活时加载）。`;
        body.append(makeContextHintBar(hint, false));
    }

    if (ext.skills.length > 3) {
        const searchWrap = document.createElement("div");
        searchWrap.className = "ext-search-wrap";
        const icon = document.createElement("span");
        icon.className = "history-search-icon";
        icon.innerHTML = ICON_SEARCH;
        const input = document.createElement("input");
        input.type = "text";
        input.className = "ext-search";
        input.placeholder = "搜索 Skill 名称或描述...";
        input.value = ui.skillsQuery;
        input.addEventListener("input", () => {
            ui.skillsQuery = input.value;
            const listContainer = body.querySelector<HTMLElement>(".ext-skills-groups");
            if (listContainer) {
                listContainer.replaceChildren(...buildSkillGroups(ctx, ext.skills, ui.skillsQuery));
            }
        });
        searchWrap.append(icon, input);
        body.append(searchWrap);
    }

    const groupsWrap = document.createElement("div");
    groupsWrap.className = "ext-skills-groups";
    if (!ext.skills.length && !skillDraft) {
        const empty = document.createElement("div");
        empty.className = "ext-empty";
        empty.innerHTML = '<div class="ext-empty-title">暂无发现 Skill</div><div class="ext-empty-note">Skill 是包含 SKILL.md 的目录（工作区 .agents/skills/ 或全局 ~/.agents/skills/），可被 Agent 按需激活或通过 /名称 调用。</div>';
        groupsWrap.append(empty);
    } else {
        groupsWrap.append(...buildSkillGroups(ctx, ext.skills, ui.skillsQuery));
    }
    body.append(groupsWrap);
}

function buildSkillGroups(ctx: ExtensionsContext, skills: SkillView[], query: string): HTMLElement[] {
    const needle = query.trim().toLowerCase();
    const filtered = needle
        ? skills.filter((item) => `${item.name}\n${item.description}\n${item.sourceLabel}`.toLowerCase().includes(needle))
        : skills;

    if (!filtered.length) {
        const empty = document.createElement("div");
        empty.className = "ext-group-empty";
        empty.textContent = `未找到匹配“${query.trim()}”的 Skill`;
        return [empty];
    }

    const sections: Array<{ key: SkillView["scope"]; title: string }> = [
        { key: "workspace", title: "工作区 Skills (.agents/skills)" },
        { key: "global", title: "全局 Skills (~/.agents/skills · ~/.gemini)" },
        { key: "custom", title: "外部配置 Skills (skills.json)" },
        { key: "builtin", title: "内置 Skills" },
    ];

    const nodes: HTMLElement[] = [];
    for (const sec of sections) {
        const items = filtered.filter((s) => s.scope === sec.key);
        if (!items.length) {
            continue;
        }
        const group = document.createElement("div");
        group.className = "ext-group";
        const head = document.createElement("div");
        head.className = "ext-group-title";
        head.textContent = `${sec.title} (${items.length})`;
        group.append(head);

        for (const skill of items) {
            group.append(renderSkillCard(ctx, skill));
        }
        nodes.push(group);
    }
    return nodes;
}

function renderSkillCard(ctx: ExtensionsContext, skill: SkillView): HTMLElement {
    const card = document.createElement("div");
    card.className = `ext-row${skill.enabled ? "" : " disabled"}`;

    const top = document.createElement("div");
    top.className = "ext-row-top";

    const info = document.createElement("div");
    info.className = "ext-row-info";

    const titleRow = document.createElement("div");
    titleRow.className = "ext-row-title-row";
    const name = document.createElement("span");
    name.className = "ext-row-name";
    name.textContent = `/${skill.name}`;
    titleRow.append(name);

    if (skill.sourceLabel && skill.scope !== "builtin") {
        const srcTag = document.createElement("span");
        srcTag.className = "ext-tag";
        srcTag.textContent = skill.sourceLabel;
        titleRow.append(srcTag);
    }
    for (const extra of skill.extras ?? []) {
        const extraTag = document.createElement("span");
        extraTag.className = "ext-tag subtle";
        extraTag.textContent = extra;
        titleRow.append(extraTag);
    }
    if (typeof skill.sizeBytes === "number" && skill.sizeBytes >= 8 * 1024) {
        const sizeTag = document.createElement("span");
        const isLarge = skill.sizeBytes >= 20 * 1024;
        sizeTag.className = isLarge ? "ext-tag warn" : "ext-tag subtle";
        sizeTag.textContent = formatByteSize(skill.sizeBytes);
        sizeTag.title = `SKILL.md 体积 ${skill.sizeBytes.toLocaleString("en-US")} 字节`;
        titleRow.append(sizeTag);
    }

    const desc = document.createElement("div");
    desc.className = "ext-row-desc";
    desc.textContent = skill.description || "无描述";
    desc.title = skill.filePath;
    info.append(titleRow, desc);

    const controls = document.createElement("div");
    controls.className = "ext-row-controls";

    const openBtn = document.createElement("button");
    openBtn.type = "button";
    openBtn.className = "ext-icon-btn";
    openBtn.title = `在编辑器中打开 ${skill.filePath}`;
    openBtn.setAttribute("aria-label", `在编辑器中打开 ${skill.filePath}`);
    openBtn.innerHTML = ICON_EXTERNAL;
    openBtn.addEventListener("click", () => {
        ctx.vscode.postMessage({ type: "openSkillFile", filePath: skill.filePath });
    });
    controls.append(openBtn);

    if (skill.editable) {
        const editBtn = document.createElement("button");
        editBtn.type = "button";
        editBtn.className = "ext-icon-btn";
        editBtn.title = `编辑 Skill ${skill.name}`;
        editBtn.setAttribute("aria-label", `编辑 Skill ${skill.name}`);
        editBtn.innerHTML = ICON_EDIT;
        editBtn.addEventListener("click", () => {
            ctx.vscode.postMessage({ type: "loadSkillDetail", id: skill.id });
        });
        controls.append(editBtn);

        const delKey = `skill:${skill.id}`;
        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = `ext-del-btn${confirmDeleteKey === delKey ? " confirming" : ""}`;
        delBtn.title = confirmDeleteKey === delKey ? "再次点击确认删除" : "删除 Skill";
        delBtn.setAttribute("aria-label", confirmDeleteKey === delKey ? `确认删除 Skill ${skill.name}` : `删除 Skill ${skill.name}`);
        if (confirmDeleteKey === delKey) {
            delBtn.textContent = "确认删除";
        } else {
            delBtn.innerHTML = ICON_DELETE;
        }
        delBtn.addEventListener("click", () => {
            if (confirmDeleteKey === delKey) {
                confirmDeleteKey = "";
                ctx.vscode.postMessage({ type: "deleteSkill", id: skill.id });
            } else {
                confirmDeleteKey = delKey;
                ctx.ui.extensionsSignature = "";
                renderExtensions(ctx);
            }
        });
        controls.append(delBtn);
    }

    if (skill.toggleable) {
        const toggleLabel = document.createElement("label");
        toggleLabel.className = "ext-switch-wrap";
        toggleLabel.title = skill.enabled ? "点击禁用" : "点击启用";
        const checkbox = document.createElement("input");
        checkbox.type = "checkbox";
        checkbox.checked = skill.enabled;
        checkbox.addEventListener("change", () => {
            ctx.vscode.postMessage({
                type: "toggleSkill",
                id: skill.id,
                enabled: checkbox.checked,
            });
        });
        const track = document.createElement("span");
        track.className = "settings-switch";
        toggleLabel.append(checkbox, track);
        controls.append(toggleLabel);
    }

    top.append(info, controls);
    card.append(top);
    return card;
}

function renderSkillForm(ctx: ExtensionsContext, ext: ExtensionsStateView, draft: SkillDraft): HTMLElement {
    const form = document.createElement("div");
    form.className = "ext-form";

    const head = document.createElement("div");
    head.className = "ext-form-title";
    head.textContent = draft.originalId ? `编辑 Skill：${draft.name}` : "新建 Skill";
    form.append(head);

    if (formError) {
        const err = document.createElement("div");
        err.className = "ext-form-error";
        err.textContent = formError;
        form.append(err);
    }

    if (!draft.originalId) {
        const scopeWrap = document.createElement("div");
        scopeWrap.className = "ext-field";
        const scopeLbl = document.createElement("label");
        scopeLbl.textContent = "保存位置";
        const scopeSel = document.createElement("select");
        const optWs = document.createElement("option");
        optWs.value = "workspace";
        optWs.textContent = ext.hasWorkspace ? "工作区 (.agents/skills)" : "工作区（未打开）";
        optWs.disabled = !ext.hasWorkspace;
        const optGlobal = document.createElement("option");
        optGlobal.value = "global";
        optGlobal.textContent = "全局 (~/.agents/skills)";
        scopeSel.append(optWs, optGlobal);
        scopeSel.value = draft.scope;
        scopeSel.addEventListener("change", () => {
            draft.scope = scopeSel.value === "workspace" ? "workspace" : "global";
        });
        scopeWrap.append(scopeLbl, scopeSel);
        form.append(scopeWrap);
    }

    form.append(
        makeTextField("名称（小写字母与连字符）", "如 api-reviewer", draft.name, (v) => {
            draft.name = v;
        }),
        makeTextareaField("触发描述 (description，供 Agent 识别何时启用)", "例如：在用户要求审查 REST API 设计、错误码规范或补全 OpenAPI 文档时使用。", draft.description, 2, (v) => {
            draft.description = v;
        }),
        makeTextareaField("技能指令正文 (SKILL.md)", "输入具体的执行步骤与规范...", draft.content, 6, (v) => {
            draft.content = v;
        }),
    );

    const foot = document.createElement("div");
    foot.className = "ext-form-foot";
    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "settings-mini-btn ghost";
    cancelBtn.textContent = "取消";
    cancelBtn.addEventListener("click", () => {
        skillDraft = null;
        formError = "";
        ctx.ui.extensionsSignature = "";
        renderExtensions(ctx);
    });
    const saveBtn = document.createElement("button");
    saveBtn.type = "button";
    saveBtn.className = "settings-mini-btn primary";
    saveBtn.textContent = "保存 Skill";
    saveBtn.addEventListener("click", () => {
        formError = "";
        ctx.vscode.postMessage({
            type: "saveSkill",
            skill: {
                originalId: draft.originalId,
                scope: draft.scope,
                name: draft.name.trim(),
                description: draft.description.trim(),
                content: draft.content,
            },
        });
    });
    foot.append(cancelBtn, saveBtn);
    form.append(foot);
    return form;
}

function makeTextField(labelText: string, placeholder: string, value: string, onInput: (v: string) => void): HTMLElement {
    const wrap = document.createElement("div");
    wrap.className = "ext-field";
    const lbl = document.createElement("label");
    lbl.textContent = labelText;
    const inp = document.createElement("input");
    inp.type = "text";
    inp.spellcheck = false;
    inp.autocomplete = "off";
    inp.placeholder = placeholder;
    inp.value = value;
    inp.addEventListener("input", () => onInput(inp.value));
    wrap.append(lbl, inp);
    return wrap;
}

function makeContextHintBar(text: string, warn: boolean): HTMLDivElement {
    const bar = document.createElement("div");
    bar.className = `ext-context-hint${warn ? " warn" : ""}`;
    bar.textContent = text;
    return bar;
}

function formatByteSize(bytes: number): string {
    return `${(bytes / 1024).toFixed(bytes >= 100 * 1024 ? 0 : 1).replace(/\.0$/, "")} KB`;
}

function makeTextareaField(
    labelText: string,
    placeholder: string,
    value: string,
    rows: number,
    onInput: (v: string) => void,
): HTMLElement {
    const wrap = document.createElement("div");
    wrap.className = "ext-field";
    const lbl = document.createElement("label");
    lbl.textContent = labelText;
    const ta = document.createElement("textarea");
    ta.rows = rows;
    ta.spellcheck = false;
    ta.placeholder = placeholder;
    ta.value = value;
    ta.addEventListener("input", () => onInput(ta.value));
    wrap.append(lbl, ta);
    return wrap;
}

function showFeedback(ctx: ExtensionsContext, ok: boolean, text: string): void {
    feedbackMessage = { ok, text };
    clearTimeout(feedbackTimer);
    feedbackTimer = window.setTimeout(() => {
        feedbackMessage = null;
        ctx.ui.extensionsSignature = "";
        renderExtensions(ctx);
    }, 2600);
}

function currentExtensions(ui: UiState): ExtensionsStateView {
    return ui.state.extensions ?? {
        loading: false,
        hasWorkspace: false,
        globalMcpPath: "",
        globalSkillsDir: "",
        mcpServers: [],
        skills: [],
    };
}

/** Splits CLI arguments respecting quotes and newlines, or parses a JSON string array. */
export function parseCommandArgs(raw: string): string[] {
    const trimmed = String(raw || "").trim();
    if (!trimmed) {
        return [];
    }
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
        try {
            const parsed = JSON.parse(trimmed);
            if (Array.isArray(parsed)) {
                return parsed.map((item) => String(item)).filter((item) => item.length > 0);
            }
        } catch {
            // Fall through to shell-like token splitting
        }
    }
    const args: string[] = [];
    let current = "";
    let quote: '"' | "'" | "" = "";
    let inToken = false;
    for (let i = 0; i < trimmed.length; i += 1) {
        const ch = trimmed[i];
        if (quote) {
            if (ch === "\\" && quote === '"' && i + 1 < trimmed.length) {
                i += 1;
                current += trimmed[i];
            } else if (ch === quote) {
                quote = "";
            } else {
                current += ch;
            }
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            inToken = true;
            continue;
        }
        if (/\s/.test(ch)) {
            if (inToken) {
                args.push(current);
                current = "";
                inToken = false;
            }
            continue;
        }
        current += ch;
        inToken = true;
    }
    if (inToken) {
        args.push(current);
    }
    return args;
}

function formatCommandArgs(args: readonly string[]): string {
    return args.map((arg) => (/[\s"']/.test(arg) ? JSON.stringify(arg) : arg)).join(" ");
}

/** Parses `KEY=VALUE` or `Key: Value` lines into a key-value map. */
export function parseKeyValueLines(raw: string, preferredSep: "=" | ":"): Record<string, string> {
    const out: Record<string, string> = {};
    for (const line of String(raw || "").split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) {
            continue;
        }
        let idx = trimmed.indexOf(preferredSep);
        if (idx < 0 && preferredSep === ":") {
            idx = trimmed.indexOf("=");
        }
        if (idx <= 0) {
            continue;
        }
        const key = trimmed.slice(0, idx).trim();
        const value = trimmed.slice(idx + 1).trim();
        if (key) {
            out[key] = value;
        }
    }
    return out;
}

function formatKeyValueLines(map: Record<string, string> | undefined, sep: string): string {
    if (!map) {
        return "";
    }
    return Object.entries(map).map(([k, v]) => `${k}${sep}${v}`).join("\n");
}
