import { currentSettings } from "./settings";
import type { UiState, VsCodeApi, ViewState } from "./types";

export interface SetupContext {
    ui: UiState;
    setupEl: HTMLElement | null;
    vscode: VsCodeApi;
    setSettingsOpen: (open: boolean) => void;
}

export function shouldShowSetup(state: ViewState): boolean {
    return state.status === "setup" || (state.status === "error" && state.runtimeInstalled === false);
}

export function renderSetup(ctx: SetupContext): boolean {
    const { ui, setupEl, vscode, setSettingsOpen } = ctx;
    if (!setupEl) {
        return false;
    }
    const show = shouldShowSetup(ui.state);
    if (!show) {
        setupEl.hidden = true;
        setupEl.replaceChildren();
        return false;
    }

    setupEl.hidden = false;
    if (!setupEl.querySelector(".setup-shell")) {
        setupEl.replaceChildren();
        const shell = document.createElement("div");
        shell.className = "setup-shell";

        const hero = document.createElement("div");
        hero.className = "setup-hero";
        const heroTop = document.createElement("div");
        heroTop.className = "setup-hero-top";
        const title = document.createElement("h2");
        title.className = "setup-title";
        title.textContent = "欢迎使用 MAGY";
        const badge = document.createElement("span");
        badge.className = "setup-badge";
        badge.textContent = "系统 CLI";
        heroTop.append(title, badge);
        const sub = document.createElement("p");
        sub.className = "setup-sub";
        sub.textContent = "在侧边栏中连接系统安装的 Antigravity（反重力 / agy）CLI 编程助手。";
        hero.append(heroTop, sub);

        const steps = document.createElement("div");
        steps.className = "setup-steps";

        const step1 = document.createElement("div");
        step1.className = "setup-step";
        const num1 = document.createElement("span");
        num1.className = "setup-step-num";
        num1.textContent = "1";
        const body1 = document.createElement("div");
        body1.className = "setup-step-body";
        const head1 = document.createElement("div");
        head1.className = "setup-step-head";
        const title1 = document.createElement("span");
        title1.className = "setup-step-title";
        title1.textContent = "移至右侧辅助侧边栏";
        const tag1 = document.createElement("span");
        tag1.className = "setup-tag";
        tag1.textContent = "推荐";
        head1.append(title1, tag1);
        const desc1 = document.createElement("p");
        desc1.className = "setup-step-desc";
        desc1.textContent = "左侧保留文件资源管理器、右侧常驻 AI 对话更顺手；也可直接将左侧 MAGY 图标拖到右侧栏。";
        const moveBtn = document.createElement("button");
        moveBtn.type = "button";
        moveBtn.className = "setup-move-btn";
        moveBtn.textContent = "移动到右侧辅助栏";
        moveBtn.addEventListener("click", () => {
            vscode.postMessage({ type: "moveView" });
        });
        body1.append(head1, desc1, moveBtn);
        step1.append(num1, body1);

        const step2 = document.createElement("div");
        step2.className = "setup-step";
        const num2 = document.createElement("span");
        num2.className = "setup-step-num";
        num2.textContent = "2";
        const body2 = document.createElement("div");
        body2.className = "setup-step-body";
        const head2 = document.createElement("div");
        head2.className = "setup-step-head";
        const title2 = document.createElement("span");
        title2.className = "setup-step-title";
        title2.textContent = "准备系统 agy CLI";
        const tag2 = document.createElement("span");
        tag2.className = "setup-tag optional";
        tag2.textContent = "PATH / 自定义";
        head2.append(title2, tag2);
        const desc2 = document.createElement("p");
        desc2.className = "setup-step-desc";
        desc2.textContent = "请先在系统环境中安装 Antigravity CLI（确保终端可执行 agy），或在此填写可执行文件完整路径。";
        const binaryInput = document.createElement("input");
        binaryInput.type = "text";
        binaryInput.className = "setup-input";
        binaryInput.dataset.setupBinary = "1";
        binaryInput.spellcheck = false;
        binaryInput.autocomplete = "off";
        binaryInput.placeholder = "留空自动检测系统 PATH 中的 agy";
        binaryInput.addEventListener("input", () => {
            binaryInput.dataset.dirty = "1";
        });
        const hint2 = document.createElement("div");
        hint2.className = "setup-hint";
        hint2.dataset.setupHint = "1";
        body2.append(head2, desc2, binaryInput, hint2);
        step2.append(num2, body2);

        steps.append(step1, step2);

        const errBox = document.createElement("div");
        errBox.className = "setup-error";
        errBox.hidden = true;

        const actions = document.createElement("div");
        actions.className = "setup-actions";
        const startBtn = document.createElement("button");
        startBtn.type = "button";
        startBtn.className = "setup-primary-btn primary";
        const submitSetup = (): void => {
            binaryInput.dataset.dirty = "";
            vscode.postMessage({ type: "startSetup", binaryPath: binaryInput.value });
        };
        startBtn.addEventListener("click", submitSetup);
        binaryInput.addEventListener("keydown", (event) => {
            if (event.isComposing || event.keyCode === 229) {
                return;
            }
            if (event.key === "Enter") {
                event.preventDefault();
                submitSetup();
            }
        });

        const altBtn = document.createElement("button");
        altBtn.type = "button";
        altBtn.className = "setup-link-btn";
        altBtn.textContent = "打开设置（配置代理、路径或参数）";
        altBtn.addEventListener("click", (event) => {
            event.stopPropagation();
            setSettingsOpen(true);
        });
        actions.append(startBtn, altBtn);

        const tips = document.createElement("div");
        tips.className = "setup-tips";
        tips.textContent = "选中代码按 Ctrl+Alt+L / Cmd+Alt+L 加入对话；顶栏可管理 MCP 与 Skills 或查看用量。";

        shell.append(hero, steps, errBox, actions, tips);
        setupEl.append(shell);
    }

    const cfg = currentSettings(ui);
    const binaryInput = setupEl.querySelector<HTMLInputElement>('input[data-setup-binary="1"]');
    const hintEl = setupEl.querySelector<HTMLElement>('[data-setup-hint="1"]');
    const errEl = setupEl.querySelector<HTMLElement>(".setup-error");
    const startBtn = setupEl.querySelector<HTMLButtonElement>(".setup-primary-btn");

    if (binaryInput && binaryInput.dataset.dirty !== "1" && document.activeElement !== binaryInput) {
        binaryInput.value = cfg.binaryPath;
    }
    if (hintEl) {
        hintEl.textContent = cfg.binaryPath
            ? `当前配置路径：${cfg.binaryPath}`
            : "留空时自动在系统 PATH 及常见安装目录中查找 agy";
    }
    const isError = ui.state.status === "error";
    const errText = isError ? String(ui.state.statusText || "").trim() : "";
    if (errEl) {
        errEl.hidden = !errText;
        errEl.textContent = errText;
    }
    if (startBtn) {
        startBtn.textContent = cfg.binaryPath ? "使用指定路径并连接" : "重新检测系统 agy 并连接";
    }

    return true;
}
