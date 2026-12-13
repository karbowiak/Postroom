//! Postroom's own Rust, an nshm of the app (`nsh.json` `"dependencies"`): what the shell imports
//! from `postroom-native`. Its TypeScript declarations are generated into
//! `.nsh/types/postroom-native.d.ts`.
//!
//! macOS sends a trackpad's page swipe as a gesture of its own (`swipeWithEvent:`), which NSH's
//! views do not report: `HistorySwipes` hears it for the whole window, a message's web view
//! included. Elsewhere it hears nothing.
//!
//! An attachment saved to Downloads opens in its app or shows in Finder (`Files`): NSH offers both
//! to Rust only. On macOS the native component `postroom.pdf` shows a PDF with PDFKit.
//!
//! On Android, `Push` registers with a UnifiedPush distributor (ntfy) for Postroom's server. The
//! Java in `android/src` keeps the subscription, and decrypts and shows each message, also while
//! the app is not running; a press opens the app, and `Push.opened` names the path it opens.
//!
//! `SecureStore` keeps the native app's session between launches in the platform's secure store
//! (`secure_store.rs`): the Keychain, the Credential Manager, the Secret Service, or a key in the
//! Android Keystore.

use nsh_core::prelude::*;

mod secure_store;

#[native_module("postroom-native")]
fn native(registry: &mut Registry) {
    // A pressed push notification opens the app with its path; this hears it, also the press that
    // started the app.
    #[cfg(target_os = "android")]
    nsh::notifications::set_foreign_handler(android::Opened);
    registry
        .register::<HistorySwipes>()
        .module::<Trackpad>()
        .module::<Files>()
        .module::<Push>()
        .module::<SecureStore>();
}

/// Secrets kept in the platform's secure store: the Keychain on macOS, the Credential Manager on
/// Windows, the Secret Service on Linux, and on Android values encrypted with a key in the Android
/// Keystore. The web and iOS have none (`available` is false).
#[module]
pub struct SecureStore;

#[module]
impl SecureStore {
    /// Whether this device has a secure store: false on the web, on iOS, and on Linux while no
    /// Secret Service runs.
    pub async fn available() -> bool {
        secure_store::available().await
    }

    /// The value saved under `key`, or null when there is none. Rejects when the store cannot read
    /// it, as macOS refuses an item an earlier build of the app saved.
    pub async fn get(key: String) -> Result<Option<String>, String> {
        secure_store::get(key).await
    }

    /// Saves `value` under `key`, replacing what was there, also an item this build may not read.
    pub async fn set(key: String, value: String) -> Result<(), String> {
        secure_store::set(key, value).await
    }

    /// Forgets the value under `key`. Resolves when nothing was saved.
    pub async fn delete(key: String) -> Result<(), String> {
        secure_store::delete(key).await
    }
}

/// Push notifications through UnifiedPush on Android: the distributor apps installed, the
/// subscription Postroom's server sends to, and the path of a pressed notification. Elsewhere
/// there are no distributors and no subscription.
#[module]
pub struct Push;

#[module]
impl Push {
    /// The packages of the installed UnifiedPush distributors; ntfy's is `io.heckel.ntfy`.
    pub async fn distributors() -> Vec<String> {
        #[cfg(target_os = "android")]
        {
            android::call("distributors", None)
                .ok()
                .and_then(|list| serde_json::from_str(&list).ok())
                .unwrap_or_default()
        }
        #[cfg(not(target_os = "android"))]
        Vec::new()
    }

    /// Asks `distributor` for an endpoint. `subscription` has it once the distributor answers.
    pub async fn register(distributor: String) -> Result<(), String> {
        #[cfg(target_os = "android")]
        {
            match android::call("register", Some(&distributor))? {
                error if error.is_empty() => Ok(()),
                error => Err(error),
            }
        }
        #[cfg(not(target_os = "android"))]
        {
            let _ = distributor;
            Err("Push notifications through UnifiedPush are for Android.".into())
        }
    }

    /// The subscription as JSON: `distributor`, `endpoint` (empty until the distributor answers),
    /// `p256dh` and `auth` (the Web Push keys), and `error` (why the distributor refused).
    pub async fn subscription() -> String {
        #[cfg(target_os = "android")]
        {
            android::call("state", None).unwrap_or_else(|_| "{}".into())
        }
        #[cfg(not(target_os = "android"))]
        "{}".into()
    }

    /// Tells the distributor to drop the endpoint, and forgets the subscription and its keys.
    pub async fn unregister() -> Result<(), String> {
        #[cfg(target_os = "android")]
        android::call("unregister", None)?;
        Ok(())
    }

    /// The path of the push notification the user pressed since the last call, once.
    pub async fn opened() -> Option<String> {
        #[cfg(target_os = "android")]
        {
            android::OPENED.lock().ok()?.take()
        }
        #[cfg(not(target_os = "android"))]
        None
    }
}

#[cfg(target_os = "android")]
mod android {
    use nsh::jni::objects::{JClass, JObject, JString, JValue};
    use std::sync::Mutex;

    const PUSH: &str = "io.github.karbowiak.postroom.push.UnifiedPush";

    /// The path of the last pressed push notification, until `Push.opened` takes it.
    pub static OPENED: Mutex<Option<String>> = Mutex::new(None);

    /// Calls `UnifiedPush.<method>(Context[, String])`.
    pub fn call(method: &str, argument: Option<&str>) -> Result<String, String> {
        java(PUSH, method, argument.as_slice())
            .map_err(|error| format!("Push notifications are not available: {error}"))
    }

    /// Calls the static `<class>.<method>(Context, String…)` of the app's own Java, which answers
    /// with a string. The class is the app's, so it loads through the application's class loader,
    /// from any thread.
    pub fn java(
        class: &str,
        method: &str,
        arguments: &[&str],
    ) -> Result<String, nsh::jni::errors::Error> {
        nsh::with_env(|env| {
            // SAFETY: NSH keeps the application Context as a global reference for the process's life.
            let context = unsafe { JObject::from_raw(ndk_context::android_context().context().cast()) };
            let loader = env
                .call_method(&context, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])?
                .l()?;
            let name = env.new_string(class)?;
            let class = JClass::from(
                env.call_method(
                    &loader,
                    "loadClass",
                    "(Ljava/lang/String;)Ljava/lang/Class;",
                    &[JValue::Object(&name)],
                )?
                .l()?,
            );
            let strings = arguments
                .iter()
                .map(|argument| env.new_string(argument))
                .collect::<Result<Vec<_>, _>>()?;
            let signature = format!(
                "(Landroid/content/Context;{})Ljava/lang/String;",
                "Ljava/lang/String;".repeat(strings.len())
            );
            let mut values = vec![JValue::Object(&context)];
            values.extend(strings.iter().map(|string| JValue::Object(string)));
            let answer = env
                .call_static_method(&class, method, &signature, &values)?
                .l()?;
            let answer: String = env.get_string(&JString::from(answer))?.into();
            Ok(answer)
        })
    }

    /// Hears presses of the notifications `UnifiedPush.show` posted: their path is an extra of the
    /// intent that opens the app.
    pub struct Opened;

    impl nsh::notifications::ForeignNotificationHandler for Opened {
        fn pressed(&self, notification: &nsh::notifications::ForeignNotification) {
            let url = notification.extras.get("postroom.url").and_then(|url| url.as_str());
            if let (Some(url), Ok(mut opened)) = (url, OPENED.lock()) {
                *opened = Some(url.to_owned());
            }
        }
    }
}

/// The native components on macOS: `postroom.pdf` (`nativeComponent` in TSX) shows the PDF its
/// `data` prop holds (base64), scaled to fit its width and scrolling through the pages.
#[cfg(target_os = "macos")]
#[native_components(macos)]
fn components(components: &nsh_platform_macos::Components) {
    components.register(
        "postroom.pdf",
        std::rc::Rc::new(|_| Box::new(mac::PdfPreview::new())),
    );
}

/// Local files the app saved.
#[module]
pub struct Files;

#[module]
impl Files {
    /// Opens the file at `path` (absolute) in its default app, as Finder does. Rejects when it
    /// could not.
    pub async fn open(path: String) -> Result<(), String> {
        open_path(path).await
    }

    /// Shows the file at `path` (absolute) selected in Finder (the file manager). Rejects when it
    /// could not.
    pub async fn reveal(path: String) -> Result<(), String> {
        reveal_path(path).await
    }
}

/// The props of [`HistorySwipes`]: none.
#[derive(Debug, Clone, PartialEq, Props)]
pub struct HistorySwipesProps {}

/// The events of a [`HistorySwipes`].
#[derive(Debug, Clone, PartialEq, Event)]
pub enum HistorySwipesEvent {
    /// A page swipe to go back.
    Back,
    /// A page swipe to go forward.
    Forward,
}

/// Reports the system's page swipes (macOS: "Swipe between pages" with three fingers, or two
/// and three) while it is mounted, anywhere in the window. It shows nothing.
#[component]
pub fn HistorySwipes(
    _props: HistorySwipesProps,
    cx: Scope<HistorySwipesEvent>,
) -> impl IntoElement {
    #[cfg(target_os = "macos")]
    mac::watch(cx);
    #[cfg(not(target_os = "macos"))]
    let _ = cx;
    view()
}

/// The trackpad's settings that decide how the app reads swipes.
#[module]
pub struct Trackpad;

#[module]
impl Trackpad {
    /// Whether a two-finger sideways scroll swipes between pages (macOS's "Swipe between pages" with
    /// two fingers, or two and three). False elsewhere.
    pub async fn swipes_from_scrolls() -> bool {
        #[cfg(target_os = "macos")]
        {
            run_on_main_thread(mac::swipes_from_scrolls)
                .await
                .unwrap_or(false)
        }
        #[cfg(not(target_os = "macos"))]
        {
            false
        }
    }
}

#[cfg(target_os = "macos")]
mod mac {
    use std::{
        cell::RefCell,
        ptr::NonNull,
        sync::atomic::{AtomicU64, Ordering},
    };

    use block2::RcBlock;
    use futures_util::StreamExt;
    use nsh_core::JsonValue;
    use nsh_core::prelude::*;
    use nsh_platform_macos::NativeComponent;
    use objc2::{AllocAnyThread, MainThreadMarker, rc::Retained, runtime::AnyObject};
    use objc2_app_kit::{NSEvent, NSEventMask, NSEventType, NSView};
    use objc2_foundation::{NSData, NSDataBase64DecodingOptions, NSString};
    use objc2_pdf_kit::{PDFDocument, PDFView};

    use super::HistorySwipesEvent;

    /// A PDFKit view of the document in its `data` prop (base64): the pages one under another,
    /// scaled to the view's width. Data that is no PDF shows nothing.
    pub struct PdfPreview(Retained<PDFView>);

    impl PdfPreview {
        pub fn new() -> Self {
            let mtm =
                MainThreadMarker::new().expect("native components are made on the main thread");
            // SAFETY: a plain PDFKit view, made and configured on the main thread.
            let view = unsafe { PDFView::new(mtm) };
            unsafe { view.setAutoScales(true) };
            PdfPreview(view)
        }
    }

    impl NativeComponent for PdfPreview {
        fn view(&self) -> Retained<NSView> {
            Retained::into_super(self.0.clone())
        }

        fn set_prop(&mut self, name: &str, value: Option<&JsonValue>) {
            if name != "data" {
                return;
            }
            let document = value.and_then(JsonValue::as_str).and_then(|base64| {
                let data = NSData::initWithBase64EncodedString_options(
                    NSData::alloc(),
                    &NSString::from_str(base64),
                    NSDataBase64DecodingOptions::empty(),
                )?;
                // SAFETY: PDFKit reads the bytes; data that is no PDF gives None.
                unsafe { PDFDocument::initWithData(PDFDocument::alloc(), &data) }
            });
            // SAFETY: the view is the component's, on the main thread.
            unsafe { self.0.setDocument(document.as_deref()) };
        }
    }

    thread_local! {
        /// The monitors installed on the main thread, by the watch that installed each.
        static MONITORS: RefCell<Vec<(u64, Retained<AnyObject>)>> = const { RefCell::new(Vec::new()) };
    }
    static NEXT: AtomicU64 = AtomicU64::new(1);

    pub fn swipes_from_scrolls() -> bool {
        NSEvent::isSwipeTrackingFromScrollEventsEnabled()
    }

    /// Installs a local monitor for swipe gestures on the main thread and emits each on the
    /// engine thread, until the component goes. A swipe's `deltaX` is positive for a swipe to the
    /// right, which goes back, as Safari's does.
    pub fn watch(cx: Scope<HistorySwipesEvent>) {
        let (sender, mut swipes) = futures_channel::mpsc::unbounded::<f64>();
        let id = NEXT.fetch_add(1, Ordering::Relaxed);
        drop(run_on_main_thread(move || {
            let handler = RcBlock::new(move |event: NonNull<NSEvent>| -> *mut NSEvent {
                // SAFETY: AppKit hands the monitor a valid event for the duration of the call.
                let swipe = unsafe { event.as_ref() };
                if swipe.r#type() == NSEventType::Swipe && swipe.deltaX() != 0.0 {
                    let _ = sender.unbounded_send(swipe.deltaX());
                }
                event.as_ptr()
            });
            // SAFETY: the handler returns the event it was given, a valid pointer.
            let monitor = unsafe {
                NSEvent::addLocalMonitorForEventsMatchingMask_handler(NSEventMask::Swipe, &handler)
            };
            if let Some(monitor) = monitor {
                MONITORS.with(|monitors| monitors.borrow_mut().push((id, monitor)));
            }
        }));
        spawn(async move {
            while let Some(delta) = swipes.next().await {
                cx.emit(if delta > 0.0 {
                    HistorySwipesEvent::Back
                } else {
                    HistorySwipesEvent::Forward
                });
            }
        });
        cleanup(move || {
            drop(run_on_main_thread(move || {
                MONITORS.with(|monitors| {
                    monitors.borrow_mut().retain(|(watch, monitor)| {
                        if *watch == id {
                            // SAFETY: the monitor came from addLocalMonitorForEventsMatchingMask.
                            unsafe { NSEvent::removeMonitor(monitor) };
                        }
                        *watch != id
                    });
                });
            }));
        });
    }
}
