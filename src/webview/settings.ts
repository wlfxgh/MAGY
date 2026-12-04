import { describeOutputDetail, normalizeOutputDetail, OUTPUT_DETAIL_OPTIONS } from "../chat/outputDetail";
import { ICON_CLOSE, ICON_EXTERNAL, ICON_MINUS, ICON_PLUS } from "./icons";
import type { OutputDetailLevel, SettingsPatch, SettingsView, UiState, VsCodeApi } from "./types";
import { clampFontSize, DEFAULT_FONT_SIZE, MAX_FONT_SIZE, MIN_FONT_SIZE, proxyDisplay } from "./utils";

export interface SettingsContext {
    ui: UiState;
    settingsEl: HTMLElement | null;
    settingsButton: HTMLElement | null;
    vscode: VsCodeApi;
    setSettingsOpen: (open: boolean) => void;
    openExtensions?: (tab: "mcp" | "skills") => void;
    resizeInput: () => void;
    onOutputDetailChange?: () => void;
}

export function currentSettings(ui: UiState): SettingsView {
    const s = ui.state.settings;
    return {
        proxy: String(s?.proxy ?? ""),
        effectiveProxy: String(s?.effectiveProxy ?? ui.state.proxyUrl ?? ""),
        socksProxy: String(s?.socksProxy ?? ""),
        effectiveSocksProxy: String(s?.effectiveSocksProxy ?? ""),
        noProxy: String(s?.noProxy ?? "localhost,127.0.0.1,::1"),
        dangerouslySkipPermissions: Boolean(s?.dangerouslySkipPermissions),
        sandbox: Boolean(s?.sandbox),
        binaryPath: String(s?.binaryPath ?? ""),
        cursorDataDir: String(s?.cursorDataDir ?? ""),
        fontSize: clampFontSize(s?.fontSize),
        outputDetail: normalizeOutputDetail(s?.outputDetail),
    };
}

export function applyTypography(ui: UiState): void {
    const size = clampFontSize(currentSettings(ui).fontSize);
    document.documentElement.style.setProperty("--magy-font-size", `${size}px`);
}

function normalizeProxyInput(value: string, defaultScheme: "http" | "socks5"): string {
    const trimmed = value.trim();
    if (!trimmed) {
        return "";
    }
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
        if (defaultScheme === "socks5") {
            const scheme = trimmed.match(/^([a-z][a-z0-9+.-]*):\/\//i)?.[1]?.toLowerCase() || "";
            if (scheme === "socks" || scheme === "socks4" || scheme === "socks5" || scheme === "socks5h") {
                return trimmed;
            }
            return trimmed.replace(/^[a-z][a-z0-9+.-]*:/i, "socks5:");
        }
        return trimmed;
    }
    return `${defaultScheme}://${trimmed}`;
}

function markPendingField(el: HTMLInputElement, displayValue: string): void {
    el.dataset.dirty = "";
    el.dataset.pendingValue = displayValue;
    el.dataset.pendingUntil = String(Date.now() + 3000);
}

function clearFieldTracking(el: HTMLInputElement): void {
    el.dataset.dirty = "";
    el.dataset.pendingValue = "";
    el.dataset.pendingUntil = "";
}

function attachDraftHandlers(el: HTMLInputElement): void {
    el.addEventListener("input", () => {
        el.dataset.dirty = "1";
    });
    el.addEventListener("keydown", (event) => {
        if (event.key === "Escape") {
            el.dataset.dirty = "";
        }
    });
}

function syncProxyHint(settingsEl: HTMLElement, cfg: SettingsView): void {
    const proxyHint = settingsEl.querySelector<HTMLElement>('[data-hint="proxy"]');
    if (proxyHint) {
        const effective = proxyDisplay(cfg.effectiveProxy);
        const explicit = proxyDisplay(cfg.proxy);
        if (explicit) {
            proxyHint.textContent = `当前已指定：${explicit}`;
        } else if (effective) {
            proxyHint.textContent = `当前自动继承：${effective}`;
        } else {
            proxyHint.textContent = "当前未启用 HTTP 代理";
        }
    }
    const socksHint = settingsEl.querySelector<HTMLElement>('[data-hint="socksProxy"]');
    if (socksHint) {
        const effective = proxyDisplay(cfg.effectiveSocksProxy);
        const explicit = proxyDisplay(cfg.socksProxy);
        if (explicit) {
            socksHint.textContent = `当前已指定：${explicit}`;
        } else if (effective) {
            socksHint.textContent = `当前自动继承 ALL_PROXY：${effective}`;
        } else {
            socksHint.textContent = "当前未启用 SOCKS5；agy 部分拨号可能直连泄漏";
        }
    }
}

function syncOutputDetailUi(settingsEl: HTMLElement, level: OutputDetailLevel): void {
    const info = describeOutputDetail(level);
    for (const btn of settingsEl.querySelectorAll<HTMLButtonElement>(".settings-seg-btn[data-detail-opt]")) {
        const active = btn.dataset.detailOpt === info.value;
        btn.classList.toggle("active", active);
        btn.setAttribute("aria-pressed", active ? "true" : "false");
    }
    const hint = settingsEl.querySelector<HTMLElement>('[data-hint="outputDetail"]');
    if (hint) {
        hint.textContent = info.description;
    }
}

function flashSettingsSaved(ui: UiState, settingsEl: HTMLElement | null, text: string): void {
    if (!settingsEl) {
        return;
    }
    const badge = settingsEl.querySelector<HTMLElement>(".settings-saved");
    if (!badge) {
        return;
    }
    badge.textContent = text || "已保存";
    badge.hidden = false;
    clearTimeout(ui.settingsFeedbackTimer);
    ui.settingsFeedbackTimer = window.setTimeout(() => {
        if (badge.isConnected) {
            badge.hidden = true;
        }
    }, 2000);
}

export function renderSettings(ctx: SettingsContext, resetInputs: boolean): void {
    const { ui, settingsEl, settingsButton, vscode, setSettingsOpen, resizeInput } = ctx;
    if (!settingsEl) {
        return;
    }
    settingsEl.hidden = !ui.settingsOpen;
    if (settingsButton) {
        settingsButton.classList.toggle("active", ui.settingsOpen);
        settingsButton.setAttribute("aria-pressed", ui.settingsOpen ? "true" : "false");
    }
    if (!ui.settingsOpen) {
        return;
    }
    const cfg = currentSettings(ui);
    if (!settingsEl.querySelector(".settings-shell")) {
        settingsEl.replaceChildren();
        const shell = document.createElement("div");
        shell.className = "settings-shell";

        const head = document.createElement("div");
        head.className = "settings-head";
        const headLeft = document.createElement("div");
        headLeft.className = "settings-head-left";
        const headTitle = document.createElement("span");
        headTitle.className = "settings-head-title";
        headTitle.textContent = "MAGY 设置";
        const savedBadge = document.createElement("span");
        savedBadge.className = "settings-saved";
        savedBadge.hidden = true;
        headLeft.append(headTitle, savedBadge);

        const headActions = document.createElement("div");
        headActions.className = "settings-head-actions";
        const ideBtn = document.createElement("button");
        ideBtn.type = "button";
        ideBtn.className = "history-head-btn";
        ideBtn.title = "在编辑器设置中打开";
        ideBtn.setAttribute("aria-label", "在编辑器设置中打开全部设置");
        ideBtn.innerHTML = `${ICON_EXTERNAL}<span>全部设置</span>`;
        ideBtn.addEventListener("click", () => {
            vscode.postMessage({ type: "openIdeSettings" });
        });
        const closeBtn = document.createElement("button");
        closeBtn.type = "button";
        closeBtn.className = "history-close-btn";
        closeBtn.title = "关闭 (Esc)";
        closeBtn.setAttribute("aria-label", "关闭设置面板");
        closeBtn.innerHTML = ICON_CLOSE;
        closeBtn.addEventListener("click", () => setSettingsOpen(false));
        headActions.append(ideBtn, closeBtn);
        head.append(headLeft, headActions);

        const body = document.createElement("div");
        body.className = "settings-body";

        const accountGroup = document.createElement("div");
        accountGroup.className = "settings-group";
        const accountTitle = document.createElement("div");
        accountTitle.className = "settings-group-title";
        accountTitle.textContent = "账号与登录";

        const accountRow = document.createElement("div");
        accountRow.className = "settings-account-row";
        const accountStatus = document.createElement("div");
        accountStatus.className = "settings-account-status";
        const accountDot = document.createElement("span");
        accountDot.className = "settings-account-dot";
        accountDot.setAttribute("aria-hidden", "true");
        const accountLabel = document.createElement("span");
        accountLabel.className = "settings-account-text";
        const accountTier = document.createElement("span");
        accountTier.className = "usage-tier settings-account-tier";
        accountTier.hidden = true;
        accountStatus.append(accountDot, accountLabel, accountTier);
        const accountNote = document.createElement("div");
        accountNote.className = "settings-hint";
        accountNote.textContent = "登录状态与本机 Antigravity 凭证共享";
        accountRow.append(accountStatus, accountNote);

        const accountActions = document.createElement("div");
        accountActions.className = "settings-account-actions";
        const googleBtn = document.createElement("button");
        googleBtn.type = "button";
        googleBtn.className = "settings-action-btn";
        googleBtn.dataset.accountAction = "login";
        googleBtn.textContent = "登录 Google";
        googleBtn.addEventListener("click", () => {
            setSettingsOpen(false);
            vscode.postMessage({ type: "login", methodId: "oauth-personal" });
        });
        const logoutBtn = document.createElement("button");
        logoutBtn.type = "button";
        logoutBtn.className = "settings-action-btn danger";
        logoutBtn.dataset.accountAction = "logout";
        logoutBtn.textContent = "退出登录";
        logoutBtn.addEventListener("click", () => {
            setSettingsOpen(false);
            vscode.postMessage({ type: "logout" });
        });
        const apiKeyBtn = document.createElement("button");
        apiKeyBtn.type = "button";
        apiKeyBtn.className = "settings-action-btn";
        apiKeyBtn.dataset.accountAction = "apiKey";
        apiKeyBtn.textContent = "API Key";
        apiKeyBtn.addEventListener("click", () => {
            setSettingsOpen(false);
            vscode.postMessage({ type: "setApiKey" });
        });
        accountActions.append(googleBtn, logoutBtn, apiKeyBtn);
        accountGroup.append(accountTitle, accountRow, accountActions);

        const displayGroup = document.createElement("div");
        displayGroup.className = "settings-group";
        const displayTitle = document.createElement("div");
        displayTitle.className = "settings-group-title";
        displayTitle.textContent = "外观与排版";

        const detailField = document.createElement("div");
        detailField.className = "settings-field";
        const detailLabel = document.createElement("label");
        detailLabel.textContent = "输出详细程度";
        const detailGroup = document.createElement("div");
        detailGroup.className = "settings-segmented";
        detailGroup.dataset.field = "outputDetail";
        detailGroup.setAttribute("role", "group");
        detailGroup.setAttribute("aria-label", "输出详细程度");
        for (const opt of OUTPUT_DETAIL_OPTIONS) {
            const segBtn = document.createElement("button");
            segBtn.type = "button";
            segBtn.className = "settings-seg-btn";
            segBtn.dataset.detailOpt = opt.value;
            segBtn.textContent = opt.label;
            segBtn.title = opt.description;
            segBtn.addEventListener("click", () => {
                detailGroup.dataset.pendingValue = opt.value;
                detailGroup.dataset.pendingUntil = String(Date.now() + 3000);
                ui.state.settings = Object.assign({}, currentSettings(ui), { outputDetail: opt.value });
                syncOutputDetailUi(settingsEl, opt.value);
                ctx.onOutputDetailChange?.();
                vscode.postMessage({ type: "updateSettings", patch: { outputDetail: opt.value } });
                flashSettingsSaved(ui, settingsEl, `输出：${opt.label}`);
            });
            detailGroup.append(segBtn);
        }
        const detailHint = document.createElement("div");
        detailHint.className = "settings-hint";
        detailHint.dataset.hint = "outputDetail";
        detailField.append(detailLabel, detailGroup, detailHint);

        const fontField = document.createElement("div");
        fontField.className = "settings-field";
        const fontLabel = document.createElement("label");
        fontLabel.textContent = "字体大小";
        const fontRow = document.createElement("div");
        fontRow.className = "settings-font-row";

        const fontStepper = document.createElement("div");
        fontStepper.className = "settings-font-stepper";
        const decBtn = document.createElement("button");
        decBtn.type = "button";
        decBtn.className = "settings-mini-btn settings-font-step";
        decBtn.dataset.fontAction = "dec";
        decBtn.title = "减小字体";
        decBtn.setAttribute("aria-label", "减小字体");
        decBtn.innerHTML = ICON_MINUS;

        const fontValueWrap = document.createElement("div");
        fontValueWrap.className = "settings-font-value";
        const fontInput = document.createElement("input");
        fontInput.type = "number";
        fontInput.min = String(MIN_FONT_SIZE);
        fontInput.max = String(MAX_FONT_SIZE);
        fontInput.step = "1";
        fontInput.dataset.field = "fontSize";
        fontInput.className = "settings-font-input";
        fontInput.setAttribute("aria-label", "字体大小（像素）");
        const fontUnit = document.createElement("span");
        fontUnit.className = "settings-font-unit";
        fontUnit.textContent = "px";
        fontValueWrap.append(fontInput, fontUnit);

        const incBtn = document.createElement("button");
        incBtn.type = "button";
        incBtn.className = "settings-mini-btn settings-font-step";
        incBtn.dataset.fontAction = "inc";
        incBtn.title = "增大字体";
        incBtn.setAttribute("aria-label", "增大字体");
        incBtn.innerHTML = ICON_PLUS;
        fontStepper.append(decBtn, fontValueWrap, incBtn);

        const fontResetBtn = document.createElement("button");
        fontResetBtn.type = "button";
        fontResetBtn.className = "settings-mini-btn ghost";
        fontResetBtn.dataset.fontAction = "reset";
        fontResetBtn.textContent = "默认";

        const commitFontSize = (raw: unknown): void => {
            const next = clampFontSize(raw);
            ui.state.settings = Object.assign({}, currentSettings(ui), { fontSize: next });
            fontInput.value = String(next);
            markPendingField(fontInput, String(next));
            decBtn.disabled = next <= MIN_FONT_SIZE;
            incBtn.disabled = next >= MAX_FONT_SIZE;
            fontResetBtn.disabled = next === DEFAULT_FONT_SIZE;
            applyTypography(ui);
            resizeInput();
            vscode.postMessage({ type: "updateSettings", patch: { fontSize: next } });
            flashSettingsSaved(ui, settingsEl, `字体 ${next} px`);
        };
        attachDraftHandlers(fontInput);
        decBtn.addEventListener("click", () => commitFontSize(currentSettings(ui).fontSize - 1));
        incBtn.addEventListener("click", () => commitFontSize(currentSettings(ui).fontSize + 1));
        fontResetBtn.addEventListener("click", () => commitFontSize(DEFAULT_FONT_SIZE));
        fontInput.addEventListener("change", () => commitFontSize(fontInput.value));
        fontInput.addEventListener("keydown", (event) => {
            if (event.isComposing || event.keyCode === 229) {
                return;
            }
            if (event.key === "Enter") {
                event.preventDefault();
                commitFontSize(fontInput.value);
                fontInput.blur();
            }
        });

        fontRow.append(fontStepper, fontResetBtn);
        const fontHint = document.createElement("div");
        fontHint.className = "settings-hint";
        fontHint.textContent = `默认 ${DEFAULT_FONT_SIZE} px（范围 ${MIN_FONT_SIZE}–${MAX_FONT_SIZE} px），作用于对话正文、输入框与代码块`;
        fontField.append(fontLabel, fontRow, fontHint);
        displayGroup.append(displayTitle, detailField, fontField);

        const netGroup = document.createElement("div");
        netGroup.className = "settings-group";
        const netTitle = document.createElement("div");
        netTitle.className = "settings-group-title";
        netTitle.textContent = "网络与代理";

        const makeProxyField = (
            field: "proxy" | "socksProxy",
            labelText: string,
            placeholder: string,
            defaultScheme: "http" | "socks5",
            hintKey: "proxy" | "socksProxy",
            savedLabel: string,
        ): HTMLDivElement => {
            const fieldEl = document.createElement("div");
            fieldEl.className = "settings-field";
            const label = document.createElement("label");
            label.textContent = labelText;
            const row = document.createElement("div");
            row.className = "settings-input-row";
            const input = document.createElement("input");
            input.type = "text";
            input.dataset.field = field;
            input.spellcheck = false;
            input.autocomplete = "off";
            input.placeholder = placeholder;
            attachDraftHandlers(input);
            const clear = document.createElement("button");
            clear.type = "button";
            clear.className = "settings-mini-btn ghost";
            clear.textContent = "清空";
            const save = document.createElement("button");
            save.type = "button";
            save.className = "settings-mini-btn primary";
            save.textContent = "应用";
            const commit = (value: string): void => {
                const normalized = normalizeProxyInput(value, defaultScheme);
                const display = proxyDisplay(normalized);
                input.value = display;
                markPendingField(input, display);
                const prev = currentSettings(ui);
                const nextSettings: SettingsView = {
                    ...prev,
                    [field]: normalized,
                    ...(field === "proxy"
                        ? { effectiveProxy: normalized || (prev.proxy ? "" : prev.effectiveProxy) }
                        : { effectiveSocksProxy: normalized || (prev.socksProxy ? "" : prev.effectiveSocksProxy) }),
                };
                ui.state.settings = nextSettings;
                syncProxyHint(settingsEl, nextSettings);
                vscode.postMessage({ type: "updateSettings", patch: { [field]: normalized } });
                flashSettingsSaved(ui, settingsEl, normalized ? savedLabel : `已清空${labelText}`);
            };
            save.addEventListener("click", () => commit(input.value));
            clear.addEventListener("click", () => commit(""));
            input.addEventListener("keydown", (event) => {
                if (event.isComposing || event.keyCode === 229) {
                    return;
                }
                if (event.key === "Enter") {
                    event.preventDefault();
                    commit(input.value);
                }
            });
            row.append(input, clear, save);
            const note = document.createElement("div");
            note.className = "settings-hint";
            note.dataset.hint = hintKey;
            fieldEl.append(label, row, note);
            return fieldEl;
        };

        const proxyField = makeProxyField(
            "proxy",
            "HTTP 代理",
            "http://127.0.0.1:7890（留空继承编辑器）",
            "http",
            "proxy",
            "HTTP 代理已更新",
        );
        const socksField = makeProxyField(
            "socksProxy",
            "SOCKS5 代理",
            "socks5://127.0.0.1:7890（留空继承 ALL_PROXY）",
            "socks5",
            "socksProxy",
            "SOCKS5 代理已更新",
        );

        const noProxyField = document.createElement("div");
        noProxyField.className = "settings-field";
        const noProxyLabel = document.createElement("label");
        noProxyLabel.textContent = "不走代理的主机 (noProxy)";
        const noProxyRow = document.createElement("div");
        noProxyRow.className = "settings-input-row";
        const noProxyInput = document.createElement("input");
        noProxyInput.type = "text";
        noProxyInput.dataset.field = "noProxy";
        noProxyInput.spellcheck = false;
        noProxyInput.autocomplete = "off";
        noProxyInput.placeholder = "localhost,127.0.0.1,::1";
        attachDraftHandlers(noProxyInput);
        const noProxySave = document.createElement("button");
        noProxySave.type = "button";
        noProxySave.className = "settings-mini-btn";
        noProxySave.textContent = "应用";
        const commitNoProxy = (): void => {
            const next = noProxyInput.value.trim() || "localhost,127.0.0.1,::1";
            noProxyInput.value = next;
            markPendingField(noProxyInput, next);
            ui.state.settings = Object.assign({}, currentSettings(ui), { noProxy: next });
            vscode.postMessage({ type: "updateSettings", patch: { noProxy: next } });
            flashSettingsSaved(ui, settingsEl, "已保存");
        };
        noProxySave.addEventListener("click", commitNoProxy);
        noProxyInput.addEventListener("keydown", (event) => {
            if (event.isComposing || event.keyCode === 229) {
                return;
            }
            if (event.key === "Enter") {
                event.preventDefault();
                commitNoProxy();
            }
        });
        noProxyRow.append(noProxyInput, noProxySave);
        noProxyField.append(noProxyLabel, noProxyRow);

        const netReq = document.createElement("div");
        netReq.className = "settings-hint";
        netReq.textContent = "agy 需要 HTTP 与 SOCKS5 同时可用（常见为同一主机端口的混合代理）；只配 HTTP 时部分 Go 拨号会直连泄漏。";

        netGroup.append(netTitle, proxyField, socksField, noProxyField, netReq);

        const permGroup = document.createElement("div");
        permGroup.className = "settings-group";
        const permTitle = document.createElement("div");
        permTitle.className = "settings-group-title";
        permTitle.textContent = "权限与安全";

        const makeToggleRow = (
            field: "dangerouslySkipPermissions" | "sandbox",
            titleText: string,
            descText: string,
            danger: boolean,
        ): HTMLLabelElement => {
            const row = document.createElement("label");
            row.className = `settings-toggle${danger ? " danger" : ""}`;
            const info = document.createElement("div");
            info.className = "settings-toggle-info";
            const title = document.createElement("span");
            title.className = "settings-toggle-title";
            title.textContent = titleText;
            const desc = document.createElement("span");
            desc.className = "settings-toggle-desc";
            desc.textContent = descText;
            info.append(title, desc);
            const input = document.createElement("input");
            input.type = "checkbox";
            input.dataset.field = field;
            const track = document.createElement("span");
            track.className = "settings-switch";
            input.addEventListener("change", () => {
                const checked = input.checked;
                markPendingField(input, String(checked));
                ui.state.settings = Object.assign({}, currentSettings(ui), { [field]: checked });
                const patch: SettingsPatch = { [field]: checked };
                vscode.postMessage({ type: "updateSettings", patch });
                flashSettingsSaved(ui, settingsEl, "已保存");
            });
            row.append(info, input, track);
            return row;
        };

        permGroup.append(
            permTitle,
            makeToggleRow("dangerouslySkipPermissions", "跳过权限确认", "启用 --dangerously-skip-permissions 自动放行操作", true),
            makeToggleRow("sandbox", "沙盒模式", "启动反重力时附带 --sandbox 沙盒隔离", false),
        );

        const pathGroup = document.createElement("div");
        pathGroup.className = "settings-group";
        const pathTitle = document.createElement("div");
        pathTitle.className = "settings-group-title";
        pathTitle.textContent = "运行时与路径";

        const makePathField = (
            field: "binaryPath" | "cursorDataDir",
            labelText: string,
            placeholder: string,
        ): HTMLDivElement => {
            const wrap = document.createElement("div");
            wrap.className = "settings-field";
            const lbl = document.createElement("label");
            lbl.textContent = labelText;
            const row = document.createElement("div");
            row.className = "settings-input-row";
            const inp = document.createElement("input");
            inp.type = "text";
            inp.dataset.field = field;
            inp.spellcheck = false;
            inp.autocomplete = "off";
            inp.placeholder = placeholder;
            attachDraftHandlers(inp);
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "settings-mini-btn";
            btn.textContent = "应用";
            const commit = (): void => {
                const next = inp.value.trim();
                inp.value = next;
                markPendingField(inp, next);
                ui.state.settings = Object.assign({}, currentSettings(ui), { [field]: next });
                const patch: SettingsPatch = { [field]: next };
                vscode.postMessage({ type: "updateSettings", patch });
                flashSettingsSaved(ui, settingsEl, "已保存");
            };
            btn.addEventListener("click", commit);
            inp.addEventListener("keydown", (event) => {
                if (event.isComposing || event.keyCode === 229) {
                    return;
                }
                if (event.key === "Enter") {
                    event.preventDefault();
                    commit();
                }
            });
            row.append(inp, btn);
            wrap.append(lbl, row);
            return wrap;
        };

        pathGroup.append(
            pathTitle,
            makePathField("binaryPath", "Antigravity CLI 路径 (binaryPath)", "留空自动使用系统 PATH 中的 agy"),
            makePathField("cursorDataDir", "Cursor 数据目录 (cursorDataDir)", "留空自动探测本机 Cursor 目录"),
        );

        const extGroup = document.createElement("div");
        extGroup.className = "settings-group";
        const extTitle = document.createElement("div");
        extTitle.className = "settings-group-title";
        extTitle.textContent = "扩展与能力";
        const extGrid = document.createElement("div");
        extGrid.className = "settings-actions-grid";
        const mcpBtn = document.createElement("button");
        mcpBtn.type = "button";
        mcpBtn.className = "settings-action-btn";
        mcpBtn.dataset.extEntry = "mcp";
        mcpBtn.textContent = "配置 MCP 服务器";
        mcpBtn.addEventListener("click", (event) => {
            event.stopPropagation();
            ctx.openExtensions?.("mcp");
        });
        const skillBtn = document.createElement("button");
        skillBtn.type = "button";
        skillBtn.className = "settings-action-btn";
        skillBtn.dataset.extEntry = "skills";
        skillBtn.textContent = "管理 Skills 技能";
        skillBtn.addEventListener("click", (event) => {
            event.stopPropagation();
            ctx.openExtensions?.("skills");
        });
        extGrid.append(mcpBtn, skillBtn);
        const extHint = document.createElement("div");
        extHint.className = "settings-hint";
        extHint.textContent = "支持全局 (~/.gemini/config) 与当前工作区 (.agents) 配置，也可在输入框发送 /mcp 或 /skills。";
        extGroup.append(extTitle, extGrid, extHint);

        const actGroup = document.createElement("div");
        actGroup.className = "settings-group";
        const actTitle = document.createElement("div");
        actTitle.className = "settings-group-title";
        actTitle.textContent = "运行操作";
        const actGrid = document.createElement("div");
        actGrid.className = "settings-actions-grid";
        const makeActionBtn = (
            label: string,
            msgType: "checkRuntime" | "setApiKey" | "showLog" | "retry",
            closePanel: boolean,
        ): HTMLButtonElement => {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "settings-action-btn";
            btn.textContent = label;
            btn.addEventListener("click", () => {
                if (closePanel) {
                    setSettingsOpen(false);
                }
                vscode.postMessage({ type: msgType });
            });
            return btn;
        };
        const logBtn = makeActionBtn("查看运行日志", "showLog", false);
        logBtn.classList.add("wide");
        actGrid.append(
            makeActionBtn("检测系统 CLI", "checkRuntime", true),
            makeActionBtn("重连反重力", "retry", true),
            logBtn,
        );
        actGroup.append(actTitle, actGrid);

        body.append(accountGroup, displayGroup, netGroup, permGroup, pathGroup, extGroup, actGroup);
        shell.append(head, body);
        settingsEl.append(shell);
    }

    const setFieldValue = (field: string, value: string | boolean): void => {
        const el = settingsEl.querySelector<HTMLInputElement>(`input[data-field="${field}"]`);
        if (!el) {
            return;
        }
        if (resetInputs) {
            clearFieldTracking(el);
            if (el.type === "checkbox") {
                el.checked = Boolean(value);
            } else {
                el.value = String(value);
            }
            return;
        }
        const incoming = el.type === "checkbox" ? String(Boolean(value)) : String(value);
        const until = Number(el.dataset.pendingUntil || "0");
        if (until > 0) {
            if (incoming === (el.dataset.pendingValue ?? "") || Date.now() >= until) {
                el.dataset.pendingUntil = "";
                el.dataset.pendingValue = "";
            } else {
                return;
            }
        }
        if (el.type === "checkbox") {
            el.checked = Boolean(value);
            return;
        }
        if (el.dataset.dirty === "1" || document.activeElement === el) {
            return;
        }
        el.value = String(value);
    };
    setFieldValue("proxy", proxyDisplay(cfg.proxy));
    setFieldValue("socksProxy", proxyDisplay(cfg.socksProxy));
    setFieldValue("noProxy", cfg.noProxy);
    setFieldValue("dangerouslySkipPermissions", cfg.dangerouslySkipPermissions);
    setFieldValue("sandbox", cfg.sandbox);
    setFieldValue("binaryPath", cfg.binaryPath);
    setFieldValue("cursorDataDir", cfg.cursorDataDir);
    setFieldValue("fontSize", String(cfg.fontSize));
    const detailEl = settingsEl.querySelector<HTMLElement>('.settings-segmented[data-field="outputDetail"]');
    if (detailEl) {
        if (resetInputs) {
            detailEl.dataset.pendingValue = "";
            detailEl.dataset.pendingUntil = "";
            syncOutputDetailUi(settingsEl, cfg.outputDetail);
        } else {
            const until = Number(detailEl.dataset.pendingUntil || "0");
            const pendingVal = detailEl.dataset.pendingValue || "";
            if (until > 0 && pendingVal !== cfg.outputDetail && Date.now() < until) {
                syncOutputDetailUi(settingsEl, normalizeOutputDetail(pendingVal));
            } else {
                detailEl.dataset.pendingUntil = "";
                detailEl.dataset.pendingValue = "";
                syncOutputDetailUi(settingsEl, cfg.outputDetail);
            }
        }
    }
    const decFontBtn = settingsEl.querySelector<HTMLButtonElement>('button[data-font-action="dec"]');
    const incFontBtn = settingsEl.querySelector<HTMLButtonElement>('button[data-font-action="inc"]');
    const resetFontBtn = settingsEl.querySelector<HTMLButtonElement>('button[data-font-action="reset"]');
    if (decFontBtn) {
        decFontBtn.disabled = cfg.fontSize <= MIN_FONT_SIZE;
    }
    if (incFontBtn) {
        incFontBtn.disabled = cfg.fontSize >= MAX_FONT_SIZE;
    }
    if (resetFontBtn) {
        resetFontBtn.disabled = cfg.fontSize === DEFAULT_FONT_SIZE;
    }

    const proxyEl = settingsEl.querySelector<HTMLInputElement>('input[data-field="proxy"]');
    const socksEl = settingsEl.querySelector<HTMLInputElement>('input[data-field="socksProxy"]');
    const proxyPending = Boolean(proxyEl && Number(proxyEl.dataset.pendingUntil || "0") > Date.now());
    const socksPending = Boolean(socksEl && Number(socksEl.dataset.pendingUntil || "0") > Date.now());
    if (resetInputs || (!proxyPending && !socksPending)) {
        syncProxyHint(settingsEl, cfg);
    }

    const authed = Boolean(ui.state.authenticated);
    const busy = Boolean(ui.state.busy);
    const dotEl = settingsEl.querySelector<HTMLElement>(".settings-account-dot");
    const accTextEl = settingsEl.querySelector<HTMLElement>(".settings-account-text");
    const tierEl = settingsEl.querySelector<HTMLElement>(".settings-account-tier");
    const loginAccBtn = settingsEl.querySelector<HTMLButtonElement>('[data-account-action="login"]');
    const logoutAccBtn = settingsEl.querySelector<HTMLButtonElement>('[data-account-action="logout"]');
    const apiKeyAccBtn = settingsEl.querySelector<HTMLButtonElement>('[data-account-action="apiKey"]');
    if (dotEl) {
        dotEl.dataset.state = authed
            ? "ready"
            : (ui.state.status === "connecting" ? "connecting" : (ui.state.status === "auth" ? "auth" : "off"));
    }
    if (accTextEl) {
        accTextEl.textContent = authed
            ? "已登录 Antigravity"
            : (!ui.state.runtimeInstalled
                ? "未检测到系统 agy CLI"
                : (ui.state.status === "connecting" ? "正在检查登录状态…" : "未登录"));
    }
    if (tierEl) {
        const tierName = authed ? (ui.state.quota?.tier?.name || "") : "";
        tierEl.textContent = tierName;
        tierEl.hidden = !tierName;
    }
    if (loginAccBtn) {
        loginAccBtn.textContent = authed ? "切换账号" : "登录 Google";
        loginAccBtn.disabled = busy || !ui.state.runtimeInstalled;
    }
    if (logoutAccBtn) {
        logoutAccBtn.disabled = busy || !authed;
    }
    if (apiKeyAccBtn) {
        apiKeyAccBtn.disabled = busy;
    }
}
