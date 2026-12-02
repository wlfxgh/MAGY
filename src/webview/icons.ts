import type { AttachmentKind } from "./types";
import { COMMON_ICON } from "../commonIcons";

/** Official ByteDance IconPark (outline) icons for webview tools and attachments. */
const TOOL_ICONS: Record<string, string> = {
    // IconPark: Base/tips
    thought: '<svg viewBox="0 0 48 48" fill="none" aria-hidden="true"><path d="M40 20C40 26.8077 35.7484 32.6224 29.7555 34.9336H24H18.2445C12.2516 32.6224 8 26.8077 8 20C8 11.1634 15.1634 4 24 4C32.8366 4 40 11.1634 40 20Z" stroke="currentColor" stroke-width="3.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M29.7557 34.9336L29.0766 43.0831C29.0334 43.6014 28.6001 44 28.08 44H19.9203C19.4002 44 18.9669 43.6014 18.9238 43.0831L18.2446 34.9336" stroke="currentColor" stroke-width="3.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M18 17V23L24 20L30 23V17" stroke="currentColor" stroke-width="3.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    // IconPark: Office/file-text
    read: '<svg viewBox="0 0 48 48" fill="none" aria-hidden="true"><path d="M10 44H38C39.1046 44 40 43.1046 40 42V14H30V4H10C8.89543 4 8 4.89543 8 6V42C8 43.1046 8.89543 44 10 44Z" stroke="currentColor" stroke-width="3.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M30 4L40 14" stroke="currentColor" stroke-width="3.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M24 22V36" stroke="currentColor" stroke-width="3.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M18 22H24L30 22" stroke="currentColor" stroke-width="3.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    // IconPark: Edit/edit
    edit: COMMON_ICON.edit,
    // IconPark: Others/terminal
    execute: '<svg viewBox="0 0 48 48" fill="none" aria-hidden="true"><rect x="4" y="8" width="40" height="32" rx="2" stroke="currentColor" stroke-width="3.8" stroke-linejoin="round"/><path d="M12 18L19 24L12 30" stroke="currentColor" stroke-width="3.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M23 32H36" stroke="currentColor" stroke-width="3.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    // IconPark: Base/search
    search: COMMON_ICON.search,
    // IconPark: Edit/list-checkbox
    plan: '<svg viewBox="0 0 48 48" fill="none" aria-hidden="true"><path d="M20 24H44" stroke="currentColor" stroke-width="3.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M20 38H44" stroke="currentColor" stroke-width="3.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M20 10H44" stroke="currentColor" stroke-width="3.8" stroke-linecap="round" stroke-linejoin="round"/><rect x="4" y="34" width="8" height="8" stroke="currentColor" stroke-width="3.8" stroke-linejoin="round"/><rect x="4" y="20" width="8" height="8" stroke="currentColor" stroke-width="3.8" stroke-linejoin="round"/><rect x="4" y="6" width="8" height="8" stroke="currentColor" stroke-width="3.8" stroke-linejoin="round"/></svg>',
    // IconPark: Base/tool
    tool: '<svg viewBox="0 0 48 48" fill="none" aria-hidden="true"><path d="M44 16C44 22.6274 38.6274 28 32 28C29.9733 28 28.0639 27.4975 26.3896 26.6104L9 44L4 39L21.3896 21.6104C20.5025 19.9361 20 18.0267 20 16C20 9.37258 25.3726 4 32 4C34.0267 4 35.9361 4.50245 37.6104 5.38959L30 13L35 18L42.6104 10.3896C43.4975 12.0639 44 13.9733 44 16Z" stroke="currentColor" stroke-width="3.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
};

export const ICON_PLUS = COMMON_ICON.plus;

export const ICON_MINUS = COMMON_ICON.minus;

export const ICON_CLOSE = COMMON_ICON.close;

export const ICON_EDIT = COMMON_ICON.edit;

export const ICON_SEARCH = COMMON_ICON.search;

export const ICON_EXTERNAL = COMMON_ICON.external;

export const ICON_IMPORT = COMMON_ICON.import;

export const ICON_EXPORT = COMMON_ICON.export;

export const ICON_CHAT = COMMON_ICON.chat;

export const ICON_DELETE = COMMON_ICON.delete;

export const ICON_USAGE = COMMON_ICON.usage;

export const ICON_REFRESH = COMMON_ICON.refresh;

export function iconSvg(kind: string): string {
    return TOOL_ICONS[kind] || TOOL_ICONS.tool;
}

export function attachmentIconSvg(kind: AttachmentKind | string): string {
    if (kind === "image") {
        return COMMON_ICON.image;
    }
    if (kind === "directory") {
        // IconPark: Office/folder-close
        return '<svg viewBox="0 0 48 48" fill="none" aria-hidden="true"><path d="M5 8C5 6.89543 5.89543 6 7 6H19L24 12H41C42.1046 12 43 12.8954 43 14V40C43 41.1046 42.1046 42 41 42H7C5.89543 42 5 41.1046 5 40V8Z" stroke="currentColor" stroke-width="3.8" stroke-linejoin="round"/><path d="M43 22H5" stroke="currentColor" stroke-width="3.8" stroke-linejoin="round"/><path d="M5 16V28" stroke="currentColor" stroke-width="3.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M43 16V28" stroke="currentColor" stroke-width="3.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    }
    // IconPark: Office/file-code
    return '<svg viewBox="0 0 48 48" fill="none" aria-hidden="true"><path d="M10 44H38C39.1046 44 40 43.1046 40 42V14H30V4H10C8.89543 4 8 4.89543 8 6V42C8 43.1046 8.89543 44 10 44Z" stroke="currentColor" stroke-width="3.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M30 4L40 14" stroke="currentColor" stroke-width="3.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M27 24L32 29L27 34" stroke="currentColor" stroke-width="3.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M21 24L16 29L21 34" stroke="currentColor" stroke-width="3.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
}
