/**
 * The side panels (reports & files, history, tools): a grid column beside the
 * chat on wide screens, a full-screen overlay below Tailwind's `lg`
 * breakpoint. `data-side-panel` marks the element App focuses when a panel
 * opens and checks for Escape.
 */
export const SIDE_PANEL_CLASS =
  "flex min-h-0 min-w-0 flex-col border-l border-kumo-line bg-kumo-base outline-none max-lg:fixed max-lg:inset-0 max-lg:z-40 max-lg:border-l-0";

/** The media query matching Tailwind's `lg` breakpoint, where panels sit beside the chat. */
export const WIDE_QUERY = "(min-width: 1024px)";
