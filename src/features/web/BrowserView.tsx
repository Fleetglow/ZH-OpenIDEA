import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTx } from "@/platform/i18n";
import { callDesktop, type BrowserBounds } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";
import { Button, copyText, Icon, IconButton, Input } from "@/ui";
import { appendAgentDraftBlock, type EditorInput } from "@/workbench/contributions";
import {
  closeBrowser,
  control,
  forgetBrowserUrl,
  patchSession,
  readBrowserUrl,
  TOOLWINDOW_KEY,
  useBrowserSession,
  useBrowserSessions,
  visit,
} from "./browserSession";
import styles from "./Web.module.css";

const EDGE = 8;
const POPUPS = '[aria-modal="true"], [data-popup]';
const FRAME_WAIT_MS = 350;

function isVisibleAt(node: HTMLElement, x: number, y: number): boolean {
  if (typeof document.elementsFromPoint !== "function") {
    return document.elementFromPoint(x, y) === node;
  }
  for (const hit of document.elementsFromPoint(x, y)) {
    // Transparent full-screen cursor locks during split or scrollbar drags don't visually cover the page.
    if (hit.hasAttribute("data-drag-cursor-surface") || hit.hasAttribute("data-scrollbar-drag-surface")) continue;
    return hit === node;
  }
  return false;
}

/** Native siblings sit above HTML. Swap the guest for its last frame while a popup is open. */
function Viewport({ sessionKey }: { sessionKey: string }) {
  const id = useBrowserSession(sessionKey).id;
  const slot = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (id === null) return;
    const node = slot.current!;
    let previous = "";
    let force = false;
    let ticks = 0;
    let frame = 0;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    let showingGuest = false;
    let popup: AbortController | null = null;
    let preview: HTMLImageElement | null = null;

    function setBounds(bounds: BrowserBounds | null) {
      showingGuest = bounds !== null;
      const key = JSON.stringify({ bounds, dpr: window.devicePixelRatio });
      const resend = force || key !== previous;
      force = false;
      if (resend) {
        previous = key;
        return control(sessionKey, { type: "layout", bounds });
      }
    }

    function clearPreview() {
      if (!preview) return;
      URL.revokeObjectURL(preview.src);
      preview.remove();
      preview = null;
    }

    async function coverGuest(popup: AbortController) {
      let url: string | undefined;
      // Release the native surface for the menu even if capture or decoding stalls.
      const timeout = setTimeout(() => {
        if (popup.signal.aborted) return;
        popup.abort();
        if (!stopped && document.querySelector(POPUPS)) void setBounds(null);
      }, FRAME_WAIT_MS);
      try {
        const bytes = await callDesktop<ArrayBuffer>("web_browser_frame", { session: id });
        if (popup.signal.aborted) return;
        url = URL.createObjectURL(new Blob([bytes], { type: "image/png" }));
        const image = new Image();
        image.className = styles.viewportFrame!;
        image.alt = "";
        image.src = url;
        await image.decode();
        if (popup.signal.aborted || stopped || !document.querySelector(POPUPS)) return;
        clearPreview();
        preview = image;
        node.append(image);
        url = undefined;
      } catch {
        // Leave the menu usable if the guest cannot provide a frame.
      } finally {
        clearTimeout(timeout);
        if (url) URL.revokeObjectURL(url);
        if (!popup.signal.aborted && !stopped && document.querySelector(POPUPS)) void setBounds(null);
      }
    }

    function sync() {
      frame = 0;
      const rect = node.getBoundingClientRect();
      const viewport = document.documentElement.getBoundingClientRect();
      const viewportWidth = viewport.width || window.innerWidth;
      const viewportHeight = viewport.height || window.innerHeight;
      const hasArea = !document.hidden && rect.width > 1 && rect.height > 1 && viewportWidth > 0 && viewportHeight > 0;
      if (hasArea && document.querySelector(POPUPS)) {
        if (showingGuest && !popup) {
          popup = new AbortController();
          void coverGuest(popup);
        } else if (!showingGuest) {
          void setBounds(null);
        }
        return false;
      }
      popup?.abort();
      popup = null;
      const visible =
        hasArea &&
        // Corners sampled a little inside: the tool window's resize handles overlap its edges.
        isVisibleAt(node, rect.left + EDGE, rect.top + EDGE) &&
        isVisibleAt(node, rect.right - EDGE, rect.bottom - EDGE);
      const bounds: BrowserBounds | null = visible
        ? {
            x: rect.left,
            y: rect.top,
            width: rect.width,
            height: rect.height,
            viewportWidth,
            viewportHeight,
          }
        : null;
      const layout = setBounds(bounds);
      if (!visible) clearPreview();
      else if (preview && layout) {
        void layout.then(() => {
          if (!document.querySelector(POPUPS)) clearPreview();
        });
      }
      return visible;
    }
    function schedule() {
      if (!frame) frame = requestAnimationFrame(sync);
    }
    const resize = new ResizeObserver(schedule);
    resize.observe(node);
    resize.observe(document.documentElement);
    const changes = new MutationObserver(schedule);
    changes.observe(document.body, { childList: true, subtree: true });
    window.addEventListener("resize", schedule);
    document.addEventListener("scroll", schedule, true);
    document.addEventListener("visibilitychange", sync);
    async function poll() {
      // A guest that stopped rendering keeps its last bounds: re-send them every couple of seconds.
      if (++ticks % 6 === 0) force = true;
      if (sync()) await control(sessionKey, { type: "status" });
      if (!stopped) timer = setTimeout(() => void poll(), 400);
    }
    void poll();
    return () => {
      stopped = true;
      popup?.abort();
      clearPreview();
      clearTimeout(timer);
      resize.disconnect();
      changes.disconnect();
      window.removeEventListener("resize", schedule);
      document.removeEventListener("scroll", schedule, true);
      document.removeEventListener("visibilitychange", sync);
      cancelAnimationFrame(frame);
      void control(sessionKey, { type: "layout", bounds: null });
    };
  }, [sessionKey, id]);
  return <div ref={slot} className={styles.viewport} data-native-surface="" />;
}

/** Short single-line summary for the fenced block header, e.g. `element <button>`. */
function elementBlockInfo(html: string): string {
  const clean = html
    .replace(/[\r\n`]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const label = clean.length > 48 ? `${clean.slice(0, 47)}…` : clean;
  return label ? `element ${label}` : "element";
}

/** Trust gate shared by the tool window and editor tabs. */
function TrustedPanel({ sessionKey }: { sessionKey: string }) {
  const project = useProject((s) => s.project);
  const remote = useRemote((s) => !!s.session);
  const t = useTx();
  return project?.trusted && !remote ? (
    <BrowserPanel key={project.root} sessionKey={sessionKey} />
  ) : (
    <p className={styles.message}>{t("Element inspection requires a trusted local project.")}</p>
  );
}

/** The right-hand Browser tool window. */
export function BrowserView() {
  return <TrustedPanel sessionKey={TOOLWINDOW_KEY} />;
}

/** A browser tab in the editor area, keyed by its input. */
export function BrowserEditor({ input }: { input: EditorInput }) {
  return <TrustedPanel sessionKey={input.key} />;
}

function BrowserPanel({ sessionKey }: { sessionKey: string }) {
  const t = useTx();
  const { id, ready, location, element, error } = useBrowserSession(sessionKey);
  const [draft, setDraft] = useState<string | null>(null);
  // Restore a saved page at most once while this panel is mounted.
  const restoreTried = useRef(false);
  useEffect(() => {
    if (id !== null || error || restoreTried.current) return;
    const saved = readBrowserUrl(sessionKey);
    if (saved) {
      restoreTried.current = true;
      void visit(sessionKey, saved);
    }
  }, [sessionKey, id, error]);
  const url = draft ?? location?.url ?? "";
  const text = element ? [element.selector, element.html, element.styles].join("\n\n") : "";
  const navigate = (action: "back" | "forward") => {
    setDraft(null);
    if (id !== null) void control(sessionKey, { type: action });
  };
  return (
    <section className={styles.inspector} aria-label={t("Browser")}>
      <form
        className={styles.toolbar}
        onSubmit={(e) => {
          e.preventDefault();
          const address = url.trim();
          if (!address || (id !== null && !ready)) return;
          void visit(sessionKey, address).then(() => {
            if (!useBrowserSessions.getState()[sessionKey]?.error)
              setDraft((value) => (value?.trim() === address ? null : value));
          });
        }}
      >
        {ready && id !== null && (
          <>
            <IconButton icon="arrow-left" title="Back" disabled={!location?.canBack} onClick={() => navigate("back")} />
            <IconButton
              icon="arrow-right"
              title="Forward"
              disabled={!location?.canForward}
              onClick={() => navigate("forward")}
            />
            <IconButton icon="refresh" title="Reload" onClick={() => void control(sessionKey, { type: "reload" })} />
          </>
        )}
        <Input
          className={styles.address}
          aria-label={t("Page URL")}
          // oxlint-disable-next-line jsx-a11y/no-autofocus -- the panel opens to type an address
          autoFocus={id === null}
          inputMode="url"
          required
          value={url}
          placeholder="https://example.com"
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => setDraft(e.target.value)}
        />
        {ready && id !== null && (
          <>
            <IconButton
              icon="locate"
              title="Inspect Element"
              pressed={!!location?.inspecting}
              onClick={() => void control(sessionKey, { type: location?.inspecting ? "cancel" : "inspect" })}
            />
            <IconButton
              icon="close"
              title="Close"
              onClick={() => {
                setDraft(url);
                forgetBrowserUrl(sessionKey);
                closeBrowser(sessionKey);
              }}
            />
          </>
        )}
      </form>
      {location?.inspecting && (
        <p className={styles.hint} role="status">
          {t("Click an element to inspect it")}
        </p>
      )}
      {ready && id !== null ? (
        <Viewport sessionKey={sessionKey} />
      ) : (
        !error && <p className={styles.hint}>{t("Enter an HTTP or HTTPS URL and press Enter.")}</p>
      )}
      {error && (
        <p className={styles.hint} role="alert">
          {t(error)}
        </p>
      )}
      {element && (
        <div className={styles.details}>
          <div className={styles.detailsHead}>
            <Icon name="locate" size={14} />
            <h3 className={styles.detailsTitle}>{t("Selected element")}</h3>
            <IconButton
              icon="close"
              size="small"
              title="Dismiss"
              className={styles.detailsDismiss}
              onClick={() => patchSession(sessionKey, { element: null })}
            />
          </div>
          <div className={styles.detailsBody}>
            <div className={styles.selector}>{element.selector}</div>
            <pre className={styles.code}>{element.styles ? `${element.html}\n\n${element.styles}` : element.html}</pre>
          </div>
          <div className={styles.detailsActions}>
            <Button size="small" variant="secondary" icon="copy" onClick={() => void copyText(text)}>
              {t("Copy")}
            </Button>
            <Button
              size="small"
              variant="primary"
              icon="toolwindow-agents"
              onClick={() => {
                if (appendAgentDraftBlock({ kind: "block", info: elementBlockInfo(element.html), text }))
                  patchSession(sessionKey, { element: null });
                else patchSession(sessionKey, { error: t("The agent composer is unavailable.") });
              }}
            >
              {t("Add to Agent Draft")}
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}
