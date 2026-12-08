//! Use the Windows Save As dialog for browser downloads.
use super::is_download_url;
use ide_core::CancellationToken;
use std::{
    cell::RefCell,
    collections::HashMap,
    path::PathBuf,
    sync::atomic::{AtomicU64, Ordering},
};
use tauri::{Url, Window, webview::PlatformWebview};
use tauri_plugin_dialog::DialogExt;
use webview2_com::{
    DownloadStartingEventHandler,
    Microsoft::Web::WebView2::Win32::{ICoreWebView2_4, ICoreWebView2Deferral, ICoreWebView2DownloadStartingEventArgs},
    take_pwstr,
};
use windows::core::{HSTRING, Interface, PWSTR, Result};

static NEXT_DOWNLOAD: AtomicU64 = AtomicU64::new(1);

thread_local! {
    // WebView2 event interfaces cannot be marshalled. Only the ID and selected path cross threads.
    static PENDING: RefCell<HashMap<u64, (ICoreWebView2DownloadStartingEventArgs, ICoreWebView2Deferral)>> =
        RefCell::new(HashMap::new());
}

pub(super) fn install(native: PlatformWebview, owner: Window, cancel: CancellationToken) -> Result<()> {
    // The controller and download callbacks run on the UI thread.
    let webview: ICoreWebView2_4 = unsafe { native.controller().CoreWebView2()? }.cast()?;
    let handler = DownloadStartingEventHandler::create(Box::new(move |_, args| {
        if let Some(args) = args
            && let Err(error) = save_download(&args, &owner, &cancel)
        {
            tracing::warn!(%error, "could not open the browser download dialog");
        }
        Ok(())
    }));
    // WebView2 holds the handler for the lifetime of the guest.
    unsafe { webview.add_DownloadStarting(&handler, &mut 0) }
}

fn save_download(
    args: &ICoreWebView2DownloadStartingEventArgs,
    owner: &Window,
    cancel: &CancellationToken,
) -> Result<()> {
    // Leave the download cancelled until the user picks a path.
    let (url, suggested_path) = unsafe {
        args.SetCancel(true)?;
        let mut uri = PWSTR::null();
        args.DownloadOperation()?.Uri(&mut uri)?;
        let url = Url::parse(&take_pwstr(uri));
        let mut path = PWSTR::null();
        args.ResultFilePath(&mut path)?;
        (url, PathBuf::from(take_pwstr(path)))
    };
    if cancel.is_cancelled() || !url.as_ref().is_ok_and(is_download_url) {
        return Ok(());
    }

    let mut dialog = owner.dialog().file().set_parent(owner);
    if let Some(name) = suggested_path.file_name() {
        dialog = dialog.set_file_name(name.to_string_lossy());
    }
    if let Some(directory) = suggested_path.parent().filter(|path| path.is_absolute()) {
        dialog = dialog.set_directory(directory);
    }

    // Keep the original browser request on its UI thread, including its cookies and body.
    let deferral = unsafe {
        args.SetHandled(true)?;
        args.GetDeferral()?
    };
    let id = NEXT_DOWNLOAD.fetch_add(1, Ordering::Relaxed);
    PENDING.with_borrow_mut(|pending| pending.insert(id, (args.clone(), deferral)));
    let owner = owner.clone();
    let cancel = cancel.clone();
    dialog.save_file(move |selected| {
        let path = selected.and_then(|selected| selected.into_path().ok());
        if let Err(error) = owner.run_on_main_thread(move || {
            let Some((args, deferral)) = PENDING.with_borrow_mut(|pending| pending.remove(&id)) else {
                return;
            };
            let resume = || -> Result<()> {
                if let Some(path) = path.filter(|path| path.is_absolute() && !cancel.is_cancelled()) {
                    // The save dialog supplies an absolute path and confirms any overwrite.
                    unsafe {
                        args.SetResultFilePath(&HSTRING::from(path.as_os_str()))?;
                        args.SetCancel(false)?;
                    }
                }
                Ok(())
            };
            let result = resume();
            // Complete the event even when the user cancels or setting the path fails.
            let completed = unsafe { deferral.Complete() };
            if let Err(error) = result.and(completed) {
                tracing::warn!(%error, "could not finish the browser download request");
            }
        }) {
            tracing::debug!(%error, "browser window closed during the download dialog");
        }
    });
    Ok(())
}
