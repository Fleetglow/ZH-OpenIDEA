//! An unprivileged Tauri child webview for HTTP(S) pages. The workbench owns controls and new tabs.
#[cfg(windows)]
mod download;
mod frame;
mod guest;
mod snapshot;
use crate::state::AppState;
use ide_core::{CancellationToken, IdeError, IdeResult, RequestId};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
pub use snapshot::InspectedElement;
use snapshot::Selection;
use specta::Type;
use std::{
    cell::Cell,
    cell::RefCell,
    collections::HashMap,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
};
use tauri::{Emitter, EventTarget, Manager, Url, Window};
use tokio::sync::oneshot;

#[derive(Deserialize, Type)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum BrowserAction {
    Navigate { url: String },
    Back,
    Forward,
    Reload,
    Inspect,
    Cancel,
    Layout { bounds: Option<BrowserBounds> },
    Status,
}

/// CSS pixels measured from the top left of the workbench viewport, along with the viewport size.
#[derive(Clone, Copy, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct BrowserBounds {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    viewport_width: f64,
    viewport_height: f64,
}

#[derive(Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct BrowserStatus {
    url: String,
    can_back: bool,
    can_forward: bool,
    inspecting: bool,
    /// Whether the guest finished loading its current page.
    loaded: bool,
    element: Option<InspectedElement>,
}

fn page_url(value: &str) -> IdeResult<Url> {
    Url::parse(value)
        .ok()
        .filter(is_page_url)
        .ok_or_else(|| IdeError::invalid("Enter an HTTP or HTTPS URL without credentials"))
}

fn is_page_url(url: &Url) -> bool {
    url.as_str().len() <= 4096
        && matches!(url.scheme(), "http" | "https")
        && url.username().is_empty()
        && url.password().is_none()
}

fn is_download_url(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https" | "blob" | "data")
}

const GUEST_PREFIX: &str = "browser-guest-";
const NEW_TAB_EVENT: &str = "openidea://browser/new-tab";

#[derive(Clone, Serialize)]
struct NewTab {
    session: RequestId,
    url: String,
}

pub(crate) fn is_guest(label: &str) -> bool {
    label.starts_with(GUEST_PREFIX)
}

struct Document {
    url: Mutex<Url>,
    generation: AtomicU64,
    loaded: AtomicBool,
    armed: AtomicBool,
}

impl Document {
    fn new(url: Url) -> Self {
        Self {
            url: Mutex::new(url),
            generation: AtomicU64::default(),
            loaded: AtomicBool::default(),
            armed: AtomicBool::default(),
        }
    }

    fn start_navigation(&self, url: Option<&Url>) {
        if let Some(url) = url {
            *self.url.lock() = url.clone();
        }
        self.generation.fetch_add(1, Ordering::SeqCst);
        self.armed.store(false, Ordering::SeqCst);
        self.loaded.store(false, Ordering::SeqCst);
    }
}

fn unavailable(e: impl std::fmt::Display) -> IdeError {
    IdeError::unavailable(format!("Browser: {e}"))
}

struct Panel {
    cancel: CancellationToken,
    project: Arc<ide_host::Project>,
    view: guest::Surface,
    document: Arc<Document>,
}

thread_local! {
    // GTK, AppKit and WebView2 require these objects to be used and destroyed on the UI thread.
    // One window can host several browser tabs, so panels nest window label → session.
    static PANELS: RefCell<HashMap<String, HashMap<RequestId, Panel>>> = RefCell::new(HashMap::new());
}

async fn on_ui<T: Send + 'static>(
    window: Window,
    f: impl FnOnce(&Window) -> IdeResult<T> + Send + 'static,
) -> IdeResult<T> {
    let (tx, rx) = oneshot::channel();
    let owner = window.clone();
    window
        .run_on_main_thread(move || {
            let _ = tx.send(f(&owner));
        })
        .map_err(unavailable)?;
    rx.await.map_err(unavailable)?
}

fn local_project(window: &Window) -> IdeResult<Arc<ide_host::Project>> {
    let state = window.state::<AppState>();
    if state.remote_dev.get(AppState::owner_window(window.label())).is_some() {
        return Err(IdeError::unavailable("The browser requires a trusted local project"));
    }
    let project = state.project(window.label())?;
    project.require_trust()?;
    Ok(project)
}

pub async fn open(window: Window, url: String, session: RequestId) -> IdeResult<()> {
    let initial_url = page_url(&url)?;
    let project = local_project(&window)?;
    let state = window.state::<AppState>();
    let cancel = state.begin_project_request(window.label(), session);
    let token = cancel.clone();
    let opened = on_ui(window.clone(), move |w| {
        if token.is_cancelled() || !Arc::ptr_eq(&project, &local_project(w)?) {
            return Err(IdeError::cancelled());
        }
        let document = Arc::new(Document::new(initial_url.clone()));
        let builder = tauri::webview::WebviewBuilder::new(
            format!("{GUEST_PREFIX}{}-{}", w.label(), session.0),
            tauri::WebviewUrl::External(initial_url),
        )
        .incognito(true)
        .general_autofill_enabled(false)
        .devtools(false)
        .disable_drag_drop_handler()
        .on_new_window({
            let app = w.app_handle().clone();
            let target = EventTarget::webview_window(w.label());
            let token = token.clone();
            move |url, _| {
                if is_page_url(&url) && !token.is_cancelled() {
                    let payload = NewTab { session, url: url.to_string() };
                    if let Err(error) = app.emit_to(target.clone(), NEW_TAB_EVENT, payload) {
                        tracing::debug!(%error, "failed to emit browser new tab");
                    }
                }
                tauri::webview::NewWindowResponse::Deny
            }
        })
        .on_permission_request(|_, _| tauri::webview::PermissionResponse::Deny)
        .initialization_script(include_str!("element.js"))
        .on_navigation({
            let token = token.clone();
            move |target| !token.is_cancelled() && is_page_url(target)
        })
        .on_page_load({
            let doc = document.clone();
            let token = token.clone();
            move |_, payload| {
                let url = payload.url();
                let valid = is_page_url(url);
                if !valid && !matches!(url.as_str(), "" | "about:blank") {
                    token.cancel();
                    return;
                }
                if matches!(payload.event(), tauri::webview::PageLoadEvent::Started) {
                    doc.start_navigation(valid.then_some(url));
                } else if valid {
                    *doc.url.lock() = url.clone();
                    doc.loaded.store(true, Ordering::SeqCst);
                }
            }
        });
        #[cfg(target_os = "macos")]
        let builder = builder.allow_link_preview(false);
        #[cfg(not(windows))]
        let builder = builder.on_download({
            use tauri::webview::DownloadEvent;
            let token = token.clone();
            move |_, event| match event {
                DownloadEvent::Requested { url, destination } => {
                    !token.is_cancelled() && destination.is_absolute() && is_download_url(&url)
                }
                _ => true,
            }
        });
        let view = guest::Surface::new(w, builder, token.clone())?;
        let panel = Panel { cancel: token, project, view, document };
        // Tabs are keyed by session: reopening one tab cancels only that tab's panel.
        let old =
            PANELS.with_borrow_mut(|panels| panels.entry(w.label().to_owned()).or_default().insert(session, panel));
        if let Some(old) = old {
            old.cancel.cancel();
        }
        Ok(())
    })
    .await;
    if opened.is_err() {
        state.end_request(session);
        return opened;
    }
    let owner = window.clone();
    tauri::async_runtime::spawn(async move {
        cancel.cancelled().await;
        let result = on_ui(owner.clone(), move |w| {
            PANELS.with_borrow_mut(|p| {
                let mut vacant = false;
                if let Some(sessions) = p.get_mut(w.label()) {
                    sessions.remove(&session);
                    vacant = sessions.is_empty();
                }
                if vacant {
                    p.remove(w.label());
                }
            });
            Ok(())
        })
        .await;
        if let Err(error) = result {
            tracing::debug!(?error, "browser owner closed");
        }
        owner.state::<AppState>().end_request(session);
    });
    Ok(())
}

pub fn forget(label: &str) {
    if let Some(sessions) = PANELS.with_borrow_mut(|panels| panels.remove(label)) {
        for panel in sessions.into_values() {
            panel.cancel.cancel();
        }
    }
}

/// Captures the visible guest before a workbench popup temporarily takes its place.
pub async fn capture_frame(window: Window, session: RequestId) -> IdeResult<Vec<u8>> {
    let (capture, token, project, document, generation) = on_ui(window.clone(), move |w| {
        PANELS.with_borrow(|panels| {
            let panel = panels
                .get(w.label())
                .and_then(|sessions| sessions.get(&session))
                .filter(|panel| !panel.cancel.is_cancelled())
                .ok_or_else(IdeError::cancelled)?;
            if !Arc::ptr_eq(&panel.project, &local_project(w)?) {
                return Err(IdeError::cancelled());
            }
            let generation = panel.document.generation.load(Ordering::SeqCst);
            if !panel.document.loaded.load(Ordering::SeqCst) {
                return Err(unavailable("The page has not loaded"));
            }
            let capture = frame::capture(&panel.view.webview)?;
            Ok((capture, panel.cancel.clone(), panel.project.clone(), panel.document.clone(), generation))
        })
    })
    .await?;
    let png = tokio::select! {
        biased;
        _ = token.cancelled() => return Err(IdeError::cancelled()),
        result = tokio::time::timeout(std::time::Duration::from_secs(1), capture) => {
            result.map_err(unavailable)?.map_err(unavailable)??
        }
    };
    if token.is_cancelled()
        || !Arc::ptr_eq(&project, &local_project(&window)?)
        || document.generation.load(Ordering::SeqCst) != generation
    {
        return Err(IdeError::cancelled());
    }
    Ok(png)
}

pub async fn control(window: Window, session: RequestId, action: BrowserAction) -> IdeResult<BrowserStatus> {
    let (mut status, selection, token, project, document, generation) = on_ui(window.clone(), move |w| {
        PANELS.with_borrow(|p| {
            let p = p
                .get(w.label())
                .and_then(|sessions| sessions.get(&session))
                .filter(|p| !p.cancel.is_cancelled())
                .ok_or_else(IdeError::cancelled)?;
            if !Arc::ptr_eq(&p.project, &local_project(w)?) {
                return Err(IdeError::cancelled());
            }
            #[cfg(windows)]
            if p.view.is_closed() {
                p.cancel.cancel();
                return Err(IdeError::not_found("The webpage closed"));
            }
            let view = &p.view.webview;
            let mut selection = None;
            // WKWebView has no URL before its first commit; don't ask Wry to unwrap it.
            let generation = p.document.generation.load(Ordering::SeqCst);
            let mut url = None;
            if p.document.loaded.load(Ordering::SeqCst) {
                let current = view.url().map_err(unavailable)?;
                if is_page_url(&current) {
                    *p.document.url.lock() = current.clone();
                    url = Some(current);
                } else if current.as_str() != "about:blank" {
                    p.cancel.cancel();
                    return Err(IdeError::unavailable("Browser left the allowed HTTP(S) page"));
                }
            }
            match action {
                BrowserAction::Navigate { url: target } => {
                    let target = page_url(&target)?;
                    view.navigate(target.clone()).map_err(unavailable)?;
                    if p.document.generation.load(Ordering::SeqCst) == generation {
                        let mut current = p.document.url.lock().clone();
                        current.set_fragment(target.fragment());
                        // A fragment change may not trigger a page load callback.
                        if current == target {
                            *p.document.url.lock() = target;
                        } else {
                            p.document.start_navigation(Some(&target));
                        }
                    }
                }
                BrowserAction::Back => view.eval("history.back()").map_err(unavailable)?,
                BrowserAction::Forward => view.eval("history.forward()").map_err(unavailable)?,
                BrowserAction::Reload => view.reload().map_err(unavailable)?,
                BrowserAction::Layout { bounds } => p.view.layout(w, bounds)?,
                BrowserAction::Inspect | BrowserAction::Cancel => {
                    let arm = matches!(action, BrowserAction::Inspect);
                    if arm && url.is_none() {
                        return Err(IdeError::unavailable("The page has not loaded"));
                    }
                    view.eval(if arm {
                        "window.__openideaInspect?.(true)"
                    } else {
                        "window.__openideaInspect?.(false)"
                    })
                    .map_err(unavailable)?;
                    p.document.armed.store(arm, Ordering::SeqCst);
                }
                BrowserAction::Status if url.is_some() && p.document.armed.load(Ordering::SeqCst) => {
                    let (tx, rx) = oneshot::channel();
                    let reply = Cell::new(Some(tx));
                    // Read only the gesture-gated main-frame slot through this webview's callback.
                    // The page cannot invoke an IDE command or emit an IDE event.
                    view.eval_with_callback("window.__openideaPickedElement ?? null", move |value| {
                        if let Some(tx) = reply.take() {
                            let _ = tx.send(value);
                        }
                    })
                    .map_err(unavailable)?;
                    selection = Some(rx);
                }
                BrowserAction::Status => {}
            }
            let (can_back, can_forward) = p.view.history()?;
            let status = BrowserStatus {
                url: p.document.url.lock().to_string(),
                can_back,
                can_forward,
                inspecting: p.document.armed.load(Ordering::SeqCst),
                loaded: p.document.loaded.load(Ordering::SeqCst),
                element: None,
            };
            Ok((status, selection, p.cancel.clone(), p.project.clone(), p.document.clone(), generation))
        })
    })
    .await?;
    if let Some(rx) = selection {
        let value = tokio::select! {
            biased;
            _ = token.cancelled() => return Err(IdeError::cancelled()),
            value = tokio::time::timeout(std::time::Duration::from_secs(3), rx) => value.map_err(unavailable)?.map_err(unavailable)?,
        };
        if token.is_cancelled() || !Arc::ptr_eq(&project, &local_project(&window)?) {
            return Err(IdeError::cancelled());
        }
        if document.generation.load(Ordering::SeqCst) != generation {
            status.inspecting = false;
            return Ok(status);
        }
        let json: Option<String> = serde_json::from_str(&value).map_err(unavailable)?;
        if let Some(json) = json {
            status.inspecting = false;
            document.armed.store(false, Ordering::SeqCst);
            if json == "cancel" {
                return Ok(status);
            }
            if json.len() > 8192 {
                return Err(IdeError::invalid("Element selection too large"));
            }
            status.element = Some(serde_json::from_str::<Selection>(&json).map_err(unavailable)?.preview()?);
        }
    }
    Ok(status)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tracks_navigation_address_while_loading() {
        let document = Document::new(page_url("http://localhost:3000").unwrap());
        document.loaded.store(true, Ordering::SeqCst);
        document.armed.store(true, Ordering::SeqCst);

        let target = page_url("https://example.org").unwrap();
        document.start_navigation(Some(&target));
        assert_eq!(*document.url.lock(), target);

        let redirect = page_url("https://example.net").unwrap();
        document.start_navigation(Some(&redirect));
        document.start_navigation(None);

        assert_eq!(*document.url.lock(), redirect);
        assert_eq!(document.generation.load(Ordering::SeqCst), 3);
        assert!(!document.loaded.load(Ordering::SeqCst));
        assert!(!document.armed.load(Ordering::SeqCst));
    }

    #[test]
    fn allows_http_pages_across_hosts_ports_and_schemes() {
        for url in [
            "https://example.org/",
            "http://localhost/",
            "https://[::1]/",
            "http://127.0.0.1:3000/a?key=private",
            "http://127.0.0.1:3001/b#x",
            "https://127.0.0.1:3000/",
        ] {
            assert!(page_url(url).is_ok(), "{url}");
        }
    }

    #[test]
    fn limits_serialized_page_urls_to_4096_bytes() {
        let prefix = "https://example.org/";
        let limit = format!("{prefix}{}", "a".repeat(4096 - prefix.len()));
        assert!(page_url(&limit).is_ok());
        assert!(page_url(&format!("{limit}a")).is_err());
    }

    #[test]
    fn rejects_invalid_urls_schemes_and_credentials() {
        for url in [
            "example.org",
            "file:///tmp/test",
            "data:text/html,hi",
            "javascript:void(0)",
            "tauri://localhost",
            "about:blank",
            "http://user@localhost",
            "https://user:pass@example.org",
            "https://:pass@example.org",
        ] {
            assert!(page_url(url).is_err(), "{url}");
        }
    }
}
