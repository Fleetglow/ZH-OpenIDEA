import { isTauri } from "./ipc";
import { isWebMode } from "./webBridge";

const OPENABLE_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

/** Plugins and rendered content reach this with arbitrary strings: never hand `file:` or app-launching schemes to the OS. */
export function isOpenable(url: string): boolean {
  if (url !== url.trim()) return false;
  try {
    return OPENABLE_PROTOCOLS.has(new URL(url).protocol);
  } catch {
    return false;
  }
}

/** Opens a web or `mailto:` URL with the system handler (the default browser); other schemes are ignored. */
export async function openExternalUrl(url: string): Promise<void> {
  if (!isOpenable(url)) return;
  if (!isTauri() || isWebMode()) {
    window.open(url, "_blank", "noopener");
    return;
  }
  const { openUrl } = await import("@tauri-apps/plugin-opener");
  await openUrl(url);
}

/**
 * Workbench links that ask for another window open in the system browser.
 * Middle click also needs blocking on internal links so it cannot navigate the workbench.
 */
export function installWorkbenchLinks(target: Document = document): () => void {
  const onClick = (e: MouseEvent) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.altKey) return;
    const link = e.composedPath().find((node) => node instanceof HTMLAnchorElement);
    if (!link || (!e.ctrlKey && !e.shiftKey && link.target.toLowerCase() !== "_blank")) return;
    if (!isOpenable(link.href)) return;
    e.preventDefault();
    void openExternalUrl(link.href);
  };
  const onAuxClick = (e: MouseEvent) => {
    if (e.button !== 1 || e.defaultPrevented) return;
    const link = (e.target as Element | null)?.closest?.("a[href]");
    if (!(link instanceof HTMLAnchorElement)) return;
    e.preventDefault();
    const url = new URL(link.href, location.href);
    if (/^https?:$/.test(url.protocol) && url.origin !== location.origin) void openExternalUrl(url.href);
  };
  target.addEventListener("click", onClick);
  target.addEventListener("auxclick", onAuxClick);
  return () => {
    target.removeEventListener("click", onClick);
    target.removeEventListener("auxclick", onAuxClick);
  };
}
