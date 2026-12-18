import { create } from "zustand";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import {
  call,
  commands,
  isCancelled,
  isErrorKind,
  isTauri,
  nextRequestId,
  type BrowserAction,
  type BrowserBounds,
  type BrowserStatus,
  type InspectedElement,
  type RequestId,
} from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";
import { notifyTabTitlesChanged } from "@/workbench/contributions";

/** The right-hand Browser tool window; an editor tab keys its session by its input key. */
export const TOOLWINDOW_KEY = "toolwindow";

interface Session {
  id: RequestId | null;
  ready: boolean;
  location: BrowserStatus | null;
  element: InspectedElement | null;
  error: string;
}
const empty: Session = { id: null, ready: false, location: null, element: null, error: "" };

/** One browser session per key: the tool window and every editor tab are independent. */
export const useBrowserSessions = create<Record<string, Session>>(() => ({}));

/** The session of `key`, or the empty one while it has none. */
export function useBrowserSession(key: string): Session {
  return useBrowserSessions((s) => s[key] ?? empty);
}

function session(key: string): Session {
  return useBrowserSessions.getState()[key] ?? empty;
}

/** Merge a change into one key's session, creating it empty first. */
export function patchSession(key: string, patch: Partial<Session>) {
  useBrowserSessions.setState((s) => ({ ...s, [key]: { ...(s[key] ?? empty), ...patch } }));
}

const queue = new Map<string, Promise<void>>();
const pendingLayout = new Map<string, { id: RequestId; bounds: BrowserBounds | null } | null>();

function message(e: unknown) {
  return e instanceof Error ? e.message : String(e);
}

const URLS_KEY = "openidea.web.sessions.v1";

function savedUrls(): Record<string, string> {
  return JSON.parse(localStorage.getItem(URLS_KEY) ?? "{}") as Record<string, string>;
}

/** The last address of each key, kept across launches (editor tabs restore from it). */
export function readBrowserUrl(key: string): string | null {
  return savedUrls()[key] ?? null;
}

function writeBrowserUrl(key: string, url: string) {
  const urls = savedUrls();
  if (urls[key] === url) return;
  localStorage.setItem(URLS_KEY, JSON.stringify({ ...urls, [key]: url }));
}

/** A page the user closed for good must not reopen on the next launch. */
export function forgetBrowserUrl(key: string) {
  const urls = savedUrls();
  if (!(key in urls)) return;
  delete urls[key];
  localStorage.setItem(URLS_KEY, JSON.stringify(urls));
}

export function closeBrowser(key: string) {
  const { id } = session(key);
  // Replace the session map so Zustand does not merge the deleted key back in.
  useBrowserSessions.setState((s) => {
    const next = { ...s };
    delete next[key];
    return next;
  }, true);
  queue.delete(key);
  pendingLayout.delete(key);
  notifyTabTitlesChanged();
  // The session is already gone; a failed cancel must not resurrect it with an error.
  if (id !== null) void commands.cancelRequest(id).catch(() => {});
}

function closeAllBrowserSessions() {
  for (const key of Object.keys(useBrowserSessions.getState())) closeBrowser(key);
}

export function watchBrowserOwner() {
  const project = useProject.subscribe((s, before) => {
    if (!s.project?.trusted || s.project.root !== before.project?.root) closeAllBrowserSessions();
  });
  const remote = useRemote.subscribe((s) => {
    if (s.session) closeAllBrowserSessions();
  });
  window.addEventListener("pagehide", closeAllBrowserSessions);
  return () => {
    project();
    remote();
    window.removeEventListener("pagehide", closeAllBrowserSessions);
    closeAllBrowserSessions();
  };
}

/** Native popup requests become editor tabs only while their source session is still open. */
export function watchBrowserNewTabs(open: (url: string) => void): () => void {
  if (!isTauri()) return () => {};
  let disposed = false;
  let unlisten: (() => void) | undefined;
  void getCurrentWebviewWindow()
    .listen<{ session: RequestId; url: string }>("openidea://browser/new-tab", ({ payload }) => {
      if (!disposed && Object.values(useBrowserSessions.getState()).some((s) => s.id === payload.session && s.ready))
        open(payload.url);
    })
    .then((off) => {
      if (disposed) off();
      else unlisten = off;
    });
  return () => {
    disposed = true;
    unlisten?.();
  };
}

// A port after a bare domain or localhost is part of the address.
const BARE_ADDRESS_WITH_PORT = /^(?:localhost|[^\s/:?#]+\.[^\s/:?#]+|\[[\da-f:.]+\]):\d+(?=[/?#]|$)/i;
const SCHEME = /^[a-z][a-z\d+.-]*:/i;

function addressUrl(input: string): string {
  const address = input.trim();
  if (SCHEME.test(address) && !BARE_ADDRESS_WITH_PORT.test(address)) return address;
  const authority = address.startsWith("//") ? address : `//${address}`;
  try {
    const url = new URL(`https:${authority}`);
    const host = url.hostname;
    if (host === "localhost" || host === "localhost." || host === "[::1]" || /^127(?:\.\d+){3}$/.test(host)) {
      return new URL(`http:${authority}`).href;
    }
    return url.href;
  } catch {
    return address;
  }
}

export async function visit(key: string, address: string) {
  const url = addressUrl(address);
  const current = () => session(key);
  const { id } = current();
  // Navigate the existing guest across sites to preserve its back/forward history.
  if (id !== null) {
    await control(key, { type: "navigate", url });
    return;
  }
  const opened = nextRequestId();
  useBrowserSessions.setState((s) => ({ ...s, [key]: { ...empty, id: opened } }));
  try {
    await call(commands.webBrowserOpen(url, opened));
    if (current().id !== opened) return;
    patchSession(key, { ready: true });
    await control(key, { type: "status" });
  } catch (e) {
    if (current().id === opened) {
      useBrowserSessions.setState((s) => ({ ...s, [key]: { ...empty, error: isCancelled(e) ? "" : message(e) } }));
    }
  }
}

// Serialize layout (including hide), toolbar actions and reads. A late reply cannot affect a new project/session.
export function control(key: string, action: BrowserAction): Promise<void> {
  const current = () => session(key);
  const id = current().id;
  if (id === null) return queue.get(key) ?? Promise.resolve();
  const pending = pendingLayout.get(key);
  if (action.type === "layout" && pending?.id === id) {
    pending.bounds = action.bounds;
    return queue.get(key) ?? Promise.resolve();
  }
  const layoutEntry = action.type === "layout" ? { id, bounds: action.bounds } : null;
  pendingLayout.delete(key);
  if (layoutEntry) pendingLayout.set(key, layoutEntry);
  const next = (queue.get(key) ?? Promise.resolve()).then(async () => {
    if (layoutEntry && pendingLayout.get(key) === layoutEntry) pendingLayout.delete(key);
    if (current().id !== id || !current().ready) return;
    const effective: BrowserAction = layoutEntry ? { type: "layout", bounds: layoutEntry.bounds } : action;
    try {
      const location = await call(commands.webBrowserControl(id, effective));
      if (current().id !== id) return;
      const before = current().location;
      if (
        location.element ||
        current().error ||
        before?.url !== location.url ||
        before.canBack !== location.canBack ||
        before.canForward !== location.canForward ||
        before.inspecting !== location.inspecting ||
        before.loaded !== location.loaded ||
        !["status", "layout"].includes(effective.type)
      ) {
        patchSession(key, {
          location,
          error: "",
          element:
            location.element ??
            (before?.url === location.url && ["status", "layout", "cancel"].includes(effective.type)
              ? current().element
              : null),
        });
        if (before?.url !== location.url) {
          notifyTabTitlesChanged();
          writeBrowserUrl(key, location.url);
        }
      }
    } catch (e) {
      if (current().id !== id) return;
      if (isCancelled(e)) closeBrowser(key);
      else if (isErrorKind(e, "notFound")) {
        const { location } = current();
        closeBrowser(key);
        patchSession(key, { location, error: message(e) });
      } else if (effective.type !== "status" && effective.type !== "layout") {
        // Polls and layout updates can fail while a live page is navigating.
        patchSession(key, { error: message(e) });
      }
    }
  });
  queue.set(key, next);
  return next;
}
