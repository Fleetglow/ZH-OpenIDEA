//! Capture a guest's visible viewport through the platform webview.
use super::unavailable;
use ide_core::IdeResult;
use tauri::{Webview, webview::PlatformWebview};
use tokio::sync::oneshot;

type Reply = oneshot::Sender<IdeResult<Vec<u8>>>;

pub(super) fn capture(view: &Webview) -> IdeResult<oneshot::Receiver<IdeResult<Vec<u8>>>> {
    let (tx, rx) = oneshot::channel();
    view.with_webview(move |native| capture_native(native, tx)).map_err(unavailable)?;
    Ok(rx)
}

#[cfg(windows)]
fn capture_native(native: PlatformWebview, reply: Reply) {
    use webview2_com::{
        CapturePreviewCompletedHandler, Microsoft::Web::WebView2::Win32::COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG,
    };
    use windows::Win32::{
        Foundation::{E_FAIL, HGLOBAL},
        System::Com::{STREAM_SEEK_END, STREAM_SEEK_SET, StructuredStorage::CreateStreamOnHGlobal},
    };

    // The controller and stream stay on the UI thread, including in the completion callback.
    let capture = || unsafe {
        let webview = native.controller().CoreWebView2()?;
        let stream = CreateStreamOnHGlobal(HGLOBAL::default(), true)?;
        let output = stream.clone();
        let handler = CapturePreviewCompletedHandler::create(Box::new(move |result| {
            let png = result.and_then(|()| {
                let mut len = 0;
                output.Seek(0, STREAM_SEEK_END, Some(&mut len))?;
                let len = u32::try_from(len).map_err(|_| windows::core::Error::from_hresult(E_FAIL))?;
                output.Seek(0, STREAM_SEEK_SET, None)?;
                let mut bytes = vec![0; len as usize];
                let mut read = 0;
                output.Read(bytes.as_mut_ptr().cast(), len, Some(&mut read)).ok()?;
                bytes.truncate(read as usize);
                Ok(bytes)
            });
            let _ = reply.send(png.map_err(unavailable));
            Ok(())
        }));
        webview.CapturePreview(COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG, &stream, &handler)
    };
    if let Err(error) = capture() {
        tracing::debug!(%error, "could not capture the browser viewport");
    }
}

#[cfg(target_os = "macos")]
fn capture_native(native: PlatformWebview, reply: Reply) {
    use block2::RcBlock;
    use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep, NSImage};
    use objc2_foundation::{NSDictionary, NSError};
    use objc2_web_kit::WKWebView;
    use std::cell::Cell;

    // Tauri supplies a WKWebView on the main thread. The completion block owns the reply.
    let view = unsafe { &*native.inner().cast::<WKWebView>() };
    let reply = Cell::new(Some(reply));
    let handler = RcBlock::new(move |image: *mut NSImage, error: *mut NSError| {
        let Some(reply) = reply.take() else { return };
        let png = (|| unsafe {
            if let Some(error) = error.as_ref() {
                return Err(unavailable(error.localizedDescription()));
            }
            let tiff = image.as_ref().and_then(NSImage::TIFFRepresentation);
            let bitmap = tiff.as_deref().and_then(NSBitmapImageRep::imageRepWithData);
            bitmap
                .and_then(|image| {
                    image.representationUsingType_properties(NSBitmapImageFileType::PNG, &NSDictionary::new())
                })
                .map(|data| data.to_vec())
                .ok_or_else(|| unavailable("Could not encode the browser viewport"))
        })();
        let _ = reply.send(png);
    });
    unsafe { view.takeSnapshotWithConfiguration_completionHandler(None, &handler) };
}

#[cfg(target_os = "linux")]
fn capture_native(native: PlatformWebview, reply: Reply) {
    use webkit2gtk::{SnapshotOptions, SnapshotRegion, WebViewExt, gio};

    native.inner().snapshot(SnapshotRegion::Visible, SnapshotOptions::NONE, None::<&gio::Cancellable>, move |result| {
        let png = result.map_err(unavailable).and_then(|surface| {
            let mut bytes = Vec::new();
            surface.write_to_png(&mut bytes).map_err(unavailable)?;
            Ok(bytes)
        });
        let _ = reply.send(png);
    });
}
