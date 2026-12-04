export type MessageRole = "user" | "assistant" | "thought" | "tool" | "system";

export type AttachmentKind = "selection" | "file" | "directory" | "image";

export interface CodeAttachment {
    id: string;
    kind?: AttachmentKind;
    fileName: string;
    relativePath: string;
    languageId: string;
    startLine: number;
    endLine: number;
    text: string;
    mimeType?: string;
    imageData?: string;
    sizeBytes?: number;
}

export interface ImageAttachmentInput {
    fileName?: string;
    mimeType: string;
    data: string;
    sizeBytes?: number;
    relativePath?: string;
}

export interface ToolDiff {
    path: string;
    oldText?: string;
    newText?: string;
}

export interface TokenUsage {
    inputTokens: number;
    outputTokens: number;
    cachedReadTokens: number;
    cachedWriteTokens: number;
    thoughtTokens: number;
    totalTokens: number;
}

export interface TokenCostBreakdown {
    inputCostUsd: number;
    cachedReadCostUsd: number;
    cachedWriteCostUsd: number;
    outputCostUsd: number;
    totalCostUsd: number;
    savedCostUsd: number;
}

export interface ChatTokenStats {
    contextUsed: number;
    contextSize: number;
    total: TokenUsage;
    lastTurn?: TokenUsage;
    turns: number;
    updatedAt?: number;
    modelId?: string;
    modelName?: string;
    totalCostUsd?: number;
    lastTurnCostUsd?: number;
    savedCostUsd?: number;
    costBreakdown?: TokenCostBreakdown;
}

export type ExtensionScope = "global" | "workspace";

export type McpTransport = "stdio" | "http";

export interface McpServerView {
    id: string;
    name: string;
    scope: ExtensionScope;
    transport: McpTransport;
    enabled: boolean;
    command?: string;
    args?: string[];
    env?: Record<string, string>;
    url?: string;
    headers?: Record<string, string>;
    configPath: string;
}

export interface McpServerInput {
    originalName?: string;
    name: string;
    scope: ExtensionScope;
    transport: McpTransport;
    enabled?: boolean;
    command?: string;
    args?: string[];
    env?: Record<string, string>;
    url?: string;
    headers?: Record<string, string>;
}

export interface SkillView {
    id: string;
    name: string;
    description: string;
    scope: "workspace" | "global" | "builtin" | "custom";
    sourceLabel: string;
    enabled: boolean;
    editable: boolean;
    toggleable: boolean;
    filePath: string;
    dirPath: string;
    sizeBytes?: number;
    extras?: string[];
}

export interface SkillInput {
    originalId?: string;
    name: string;
    description: string;
    content: string;
    scope: ExtensionScope;
}

export interface ExtensionsStateView {
    loading: boolean;
    hasWorkspace: boolean;
    globalMcpPath: string;
    workspaceMcpPath?: string;
    globalSkillsDir: string;
    workspaceSkillsDir?: string;
    mcpServers: McpServerView[];
    skills: SkillView[];
    error?: string;
}

export interface AccountTierView {
    id: string;
    name: string;
    upgradeUri?: string;
}

export interface QuotaBucketView {
    id: string;
    name: string;
    window: string;
    remainingFraction: number;
    resetTime?: string;
    description?: string;
}

export interface QuotaGroupView {
    name: string;
    description?: string;
    buckets: QuotaBucketView[];
}

export interface QuotaStateView {
    loading: boolean;
    fetchedAt?: number;
    error?: string;
    tier?: AccountTierView;
    description?: string;
    groups: QuotaGroupView[];
    remainingCredits?: number;
    upgradeUri?: string;
}

export interface TurnRead {
    path: string;
    first: number;
    last: number;
    chars: number;
    partial: boolean;
    repeated: [number, number][];
}

export interface AgentRead {
    path: string;
    first?: number;
    last?: number;
    repeated: [number, number][];
}

export interface TurnFileView {
    id: string;
    path: string;
    hasDiff: boolean;
    canUndo: boolean;
    note?: string;
}

export interface TurnView {
    id: string;
    usage?: TokenUsage;
    toolCalls: number;
    readCount: number;
    readChars: number;
    reads: TurnRead[];
    files: TurnFileView[];
    agentReads: AgentRead[];
}

export interface PromptPreview {
    body: string;
    history: string;
    historyMode: "none" | "attached" | "conditional";
    localCommand?: boolean;
    queued?: boolean;
    attachments: { id: string; kind: AttachmentKind; name: string; sizeBytes?: number }[];
}

export interface StoredMessage {
    id: string;
    role: MessageRole;
    text: string;
    title?: string;
    status?: string;
    kind?: string;
    detail?: string;
    filePath?: string;
    line?: number;
    diffs?: ToolDiff[];
    startedAt?: number;
    finishedAt?: number;
    imported?: boolean;
    attachments?: CodeAttachment[];
    turn?: TurnView;
}

export interface ChatMeta {
    id: string;
    title: string;
    updatedAt: number;
    cwd?: string;
    inWorkspace?: boolean;
    imported?: boolean;
    acpSessionId?: string;
    count?: number;
    preview?: string;
    totalTokens?: number;
}

export interface ContinuationHistory {
    blocks: string[];
    omitted: number;
}

export interface ChatRecord extends ChatMeta {
    createdAt: number;
    draft?: boolean;
    needsContext: boolean;
    importedHistory?: ContinuationHistory & { title?: string; source?: "handoff" };
    tokenStats?: ChatTokenStats;
    messages: StoredMessage[];
}

export interface SelectChoice {
    value: string;
    name: string;
    description?: string;
}

export interface ConfigOptionView {
    id: string;
    name: string;
    category?: string;
    current: string;
    options: SelectChoice[];
}

export interface ModeView {
    id: string;
    name: string;
    description?: string;
}

export interface AuthMethodView {
    id: string;
    name: string;
}

export type ElicitationAction = "accept" | "decline" | "cancel";

export type ElicitationFieldKind = "single" | "multi" | "text" | "number" | "boolean";

export interface ElicitationOption {
    value: string;
    label: string;
    recommended?: boolean;
}

export interface ElicitationFieldView {
    key: string;
    kind: ElicitationFieldKind;
    title: string;
    description?: string;
    required: boolean;
    options?: ElicitationOption[];
    otherKey?: string;
    otherTitle?: string;
    otherPlaceholder?: string;
    defaultValue?: string | number | boolean | string[];
    minimum?: number;
    maximum?: number;
    integer?: boolean;
    minLength?: number;
    maxLength?: number;
    format?: string;
}

export interface ElicitationView {
    requestId: string;
    mode: "form" | "url";
    title: string;
    message: string;
    fields: ElicitationFieldView[];
    url?: string;
}

export interface PermissionView {
    requestId: string;
    title: string;
    detail?: string;
    options: { id: string; name: string; kind: string }[];
}

export interface CommandView {
    name: string;
    description: string;
}

export type LinkStatus = "setup" | "disconnected" | "connecting" | "ready" | "running" | "auth" | "error";

export type OutputDetailLevel = "concise" | "standard" | "detailed" | "verbose";

export interface SettingsView {
    proxy: string;
    effectiveProxy: string;
    socksProxy: string;
    effectiveSocksProxy: string;
    noProxy: string;
    dangerouslySkipPermissions: boolean;
    sandbox: boolean;
    binaryPath: string;
    cursorDataDir: string;
    fontSize: number;
    outputDetail: OutputDetailLevel;
}

export interface ViewState {
    chats: ChatMeta[];
    activeId: string;
    activeTitle?: string;
    historyLoading?: boolean;
    loadingChatId?: string;
    messages: StoredMessage[];
    attachments: CodeAttachment[];
    status: LinkStatus;
    statusText: string;
    runtimeLabel: string;
    runtimeInstalled: boolean;
    authenticated: boolean;
    proxy: string;
    proxyUrl: string;
    usageText: string;
    busy: boolean;
    modes: ModeView[];
    currentModeId: string;
    options: ConfigOptionView[];
    authMethods: AuthMethodView[];
    permission?: PermissionView;
    elicitation?: ElicitationView;
    commands: CommandView[];
    settings?: SettingsView;
    tokenStats?: ChatTokenStats;
    quota: QuotaStateView;
    extensions?: ExtensionsStateView;
    imageSupported?: boolean;
}

export interface SettingsPatch {
    proxy?: string;
    socksProxy?: string;
    noProxy?: string;
    dangerouslySkipPermissions?: boolean;
    sandbox?: boolean;
    binaryPath?: string;
    cursorDataDir?: string;
    fontSize?: number;
    outputDetail?: OutputDetailLevel;
}

export type HostMessage =
    | { type: "snapshot"; state: ViewState }
    | { type: "delta"; message: StoredMessage }
    | { type: "status"; state: ViewState }
    | { type: "promptPreview"; requestId: number; preview: PromptPreview }
    | { type: "handoffDraft"; chatId: string; text: string }
    | { type: "handoffStarted" }
    | { type: "toggleHistory" }
    | { type: "toggleSettings" }
    | { type: "toggleUsage"; open?: boolean }
    | { type: "toggleExtensions"; tab?: "mcp" | "skills"; open?: boolean }
    | { type: "skillDetail"; id: string; name: string; description: string; content: string; scope: ExtensionScope }
    | { type: "extensionActionResult"; ok: boolean; kind: "mcp" | "skill"; message?: string };

export type WebviewMessage =
    | { type: "ready" }
    | { type: "send"; text: string }
    | { type: "previewPrompt"; requestId: number; text: string }
    | { type: "makeHandoff" }
    | { type: "saveHandoff" | "continueHandoff"; chatId: string; text: string }
    | { type: "viewTurnFile" | "undoTurnFile"; turnId: string; fileId: string }
    | { type: "compactChat" }
    | { type: "removeAttachment"; id: string }
    | { type: "pickImages" }
    | { type: "addImages"; images: ImageAttachmentInput[] }
    | { type: "cancel" }
    | { type: "newChat" }
    | { type: "refreshHistory" }
    | { type: "selectChat"; id: string }
    | { type: "deleteChat"; id: string }
    | { type: "importCursor" }
    | { type: "setOption"; configId: string; value: string }
    | { type: "setMode"; modeId: string }
    | { type: "permission"; requestId: string; optionId: string }
    | { type: "elicitation"; requestId: string; action: ElicitationAction; content?: Record<string, unknown> }
    | { type: "login"; methodId: string }
    | { type: "logout" }
    | { type: "exportChat"; id?: string }
    | { type: "setProxy"; proxy: string }
    | { type: "updateSettings"; patch: SettingsPatch }
    | { type: "setApiKey" }
    | { type: "openIdeSettings" }
    | { type: "retry" }
    | { type: "checkRuntime" }
    | { type: "startSetup"; binaryPath?: string; proxy?: string }
    | { type: "moveView" }
    | { type: "showLog" }
    | { type: "refreshQuota"; force?: boolean }
    | { type: "openLink"; href: string | null }
    | { type: "openFile"; path: string; line?: number }
    | { type: "revealPath"; path: string }
    | { type: "addDroppedPaths"; items: string[] }
    | { type: "refreshExtensions" }
    | { type: "saveMcpServer"; server: McpServerInput }
    | { type: "toggleMcpServer"; scope: ExtensionScope; name: string; enabled: boolean }
    | { type: "deleteMcpServer"; scope: ExtensionScope; name: string }
    | { type: "openMcpConfig"; scope: ExtensionScope }
    | { type: "saveSkill"; skill: SkillInput }
    | { type: "loadSkillDetail"; id: string }
    | { type: "toggleSkill"; id: string; enabled: boolean }
    | { type: "deleteSkill"; id: string }
    | { type: "openSkillFile"; filePath: string }
    | { type: "openSkillsConfig"; scope: ExtensionScope };
