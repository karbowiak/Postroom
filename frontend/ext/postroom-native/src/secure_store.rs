//! The platform's secure store, where a native app keeps its session between launches (TSX:
//! `platform/savedSession.ts`). The desktops use the `keyring` crate: the Keychain on macOS, the
//! Credential Manager on Windows and the Secret Service on Linux. Android encrypts each value with
//! an AES-GCM key in the Android Keystore (`android/src`, `SecureStore.java`). The web and iOS have
//! none here: `available` is false.
//!
//! The calls run one after another on a thread of their own, so a slow store (a Secret Service that
//! asks to unlock its collection) never holds up the engine thread, and a delete never overtakes the
//! save before it.
//!
//! macOS ties a Keychain item to the signature of the app that saved it. The release app is signed
//! ad hoc, so each update has a new signature, and the Keychain would ask for the login password
//! before the new build reads the item. The store never lets the Keychain ask: a read of such an
//! item fails (the app then asks the user to sign in), and a save replaces the item without reading
//! it.

/// The service the items are saved under, which Keychain Access, the Credential Manager and the
/// Secret Service show. A build for tests names another with `POSTROOM_SECURE_STORE_SERVICE` at
/// compile time, so it never touches the app's own items.
pub const SERVICE: &str = match option_env!("POSTROOM_SECURE_STORE_SERVICE") {
    Some(service) => service,
    None => "Postroom",
};

/// Whether this device has a secure store the app can use.
pub async fn available() -> bool {
    run(|| platform::available(SERVICE)).await.unwrap_or(false)
}

/// The value saved under `key`, or `None`.
pub async fn get(key: String) -> Result<Option<String>, String> {
    run(move || platform::get(SERVICE, &key)).await?
}

/// Saves `value` under `key`, replacing what was there.
pub async fn set(key: String, value: String) -> Result<(), String> {
    run(move || platform::set(SERVICE, &key, &value)).await?
}

/// Forgets what `key` holds. Nothing saved is no error.
pub async fn delete(key: String) -> Result<(), String> {
    run(move || platform::delete(SERVICE, &key)).await?
}

const UNAVAILABLE: &str = "This device has no secure store for Postroom.";

/// Runs `job` on the store's thread, after the calls before it.
#[cfg(any(
    target_os = "macos",
    target_os = "windows",
    target_os = "linux",
    target_os = "android"
))]
async fn run<T: Send + 'static>(job: impl FnOnce() -> T + Send + 'static) -> Result<T, String> {
    use std::{
        panic::{AssertUnwindSafe, catch_unwind},
        sync::{OnceLock, mpsc},
    };

    type Job = Box<dyn FnOnce() + Send>;
    static JOBS: OnceLock<mpsc::Sender<Job>> = OnceLock::new();
    let jobs = JOBS.get_or_init(|| {
        let (jobs, receiver) = mpsc::channel::<Job>();
        // Without the thread, every send below fails and the store answers that it stopped.
        let _ = std::thread::Builder::new()
            .name("postroom-secure-store".into())
            .spawn(move || {
                for job in receiver {
                    // A panic fails its own call (the answer is dropped), not the ones after it.
                    let _ = catch_unwind(AssertUnwindSafe(job));
                }
            });
        jobs
    });
    let (answer, answered) = futures_channel::oneshot::channel();
    jobs.send(Box::new(move || {
        let _ = answer.send(job());
    }))
    .map_err(|_| "The secure store stopped.".to_owned())?;
    answered
        .await
        .map_err(|_| "The secure store stopped.".to_owned())
}

#[cfg(not(any(
    target_os = "macos",
    target_os = "windows",
    target_os = "linux",
    target_os = "android"
)))]
async fn run<T>(job: impl FnOnce() -> T) -> Result<T, String> {
    Ok(job())
}

/// The desktops: the `keyring` crate over the system's store.
#[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
mod platform {
    use keyring::{Entry, Error};

    /// macOS and Windows always have their store. Linux has one while a Secret Service runs (GNOME
    /// Keyring, KWallet, KeePassXC); a lookup that reaches it finds the key or nothing.
    pub fn available(service: &str) -> bool {
        if cfg!(target_os = "linux") {
            return match Entry::new(service, "availability") {
                Ok(entry) => matches!(entry.get_password(), Ok(_) | Err(Error::NoEntry)),
                Err(_) => false,
            };
        }
        true
    }

    pub fn get(service: &str, key: &str) -> Result<Option<String>, String> {
        let entry = entry(service, key)?;
        match quietly(|| entry.get_password()) {
            Ok(value) => Ok(Some(value)),
            Err(Error::NoEntry) => Ok(None),
            Err(error) => Err(describe(&error)),
        }
    }

    pub fn set(service: &str, key: &str, value: &str) -> Result<(), String> {
        let entry = entry(service, key)?;
        match quietly(|| entry.set_password(value)) {
            Ok(()) => Ok(()),
            // An item an earlier build saved, which this one may not read: keyring could not read it
            // to update it, and then could not add a second. Replace it.
            Err(error) if mac::is_duplicate(&error) => {
                mac::forget(service, key)?;
                quietly(|| entry.set_password(value)).map_err(|error| describe(&error))
            }
            Err(error) => Err(describe(&error)),
        }
    }

    pub fn delete(service: &str, key: &str) -> Result<(), String> {
        if cfg!(target_os = "macos") {
            return mac::forget(service, key);
        }
        match entry(service, key)?.delete_credential() {
            Ok(()) | Err(Error::NoEntry) => Ok(()),
            Err(error) => Err(describe(&error)),
        }
    }

    fn entry(service: &str, key: &str) -> Result<Entry, String> {
        Entry::new(service, key).map_err(|error| describe(&error))
    }

    /// Runs `call` with the Keychain's own prompts off (macOS): what would ask the user fails instead.
    fn quietly<T>(call: impl FnOnce() -> T) -> T {
        #[cfg(target_os = "macos")]
        let _prompts_off =
            security_framework::os::macos::keychain::SecKeychain::disable_user_interaction().ok();
        call()
    }

    pub fn describe(error: &Error) -> String {
        match error {
            Error::NoStorageAccess(_) => format!("{}: {error}", super::UNAVAILABLE),
            Error::PlatformFailure(_) if mac::is_unreadable(error) => {
                "This build of Postroom may not read what an earlier build saved.".to_owned()
            }
            _ => error.to_string(),
        }
    }

    #[cfg(target_os = "macos")]
    mod mac {
        use keyring::Error;
        use security_framework::base::Error as SecurityError;

        const DUPLICATE_ITEM: i32 = -25299;
        const AUTH_FAILED: i32 = -25293;
        const ITEM_NOT_FOUND: i32 = -25300;

        fn code(error: &Error) -> Option<i32> {
            match error {
                Error::PlatformFailure(inner) | Error::NoStorageAccess(inner) => inner
                    .downcast_ref::<SecurityError>()
                    .map(|error| error.code()),
                _ => None,
            }
        }

        pub fn is_duplicate(error: &Error) -> bool {
            code(error) == Some(DUPLICATE_ITEM)
        }

        /// The Keychain refused the read: the item's access list names another signature, and the
        /// prompt that would let this one in is off.
        pub fn is_unreadable(error: &Error) -> bool {
            code(error) == Some(AUTH_FAILED)
        }

        /// Deletes the item without reading it, which needs no prompt even when this build may not
        /// read it (keyring reads an item before it deletes it).
        pub fn forget(service: &str, key: &str) -> Result<(), String> {
            match super::quietly(|| {
                security_framework::passwords::delete_generic_password(service, key)
            }) {
                Ok(()) => Ok(()),
                Err(error) if error.code() == ITEM_NOT_FOUND => Ok(()),
                Err(error) => Err(error.to_string()),
            }
        }
    }

    #[cfg(not(target_os = "macos"))]
    mod mac {
        pub fn is_duplicate(_: &keyring::Error) -> bool {
            false
        }

        pub fn is_unreadable(_: &keyring::Error) -> bool {
            false
        }

        pub fn forget(_: &str, _: &str) -> Result<(), String> {
            Ok(())
        }
    }

    #[cfg(test)]
    mod tests {
        //! These reach the system's store under a service of their own, which each test removes
        //! again. Run them with `cargo test -- --ignored`.
        use super::*;
        use std::sync::{Mutex, MutexGuard};

        /// A test's own service, removed when it ends. The tests run one at a time, as the app's
        /// calls do: the Keychain's prompts are off for the whole process while a call runs.
        struct Service(String, #[allow(dead_code)] MutexGuard<'static, ()>);

        static ONE_AT_A_TIME: Mutex<()> = Mutex::new(());

        impl Service {
            fn new(name: &str) -> Self {
                let turn = ONE_AT_A_TIME
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                let nonce = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|time| time.as_nanos())
                    .unwrap_or_default();
                Service(
                    format!(
                        "io.github.karbowiak.postroom.test.{name}.{}.{nonce}",
                        std::process::id()
                    ),
                    turn,
                )
            }
        }

        impl Drop for Service {
            fn drop(&mut self) {
                for key in ["https://postroom.example.test", "availability"] {
                    let _ = delete(&self.0, key);
                }
            }
        }

        #[test]
        #[ignore = "uses the system's secure store"]
        fn saves_replaces_reads_and_forgets() {
            let service = Service::new("round-trip");
            let key = "https://postroom.example.test";
            assert!(available(&service.0));
            assert_eq!(get(&service.0, key), Ok(None));
            set(&service.0, key, "imapmcp_session=first").unwrap();
            assert_eq!(
                get(&service.0, key).unwrap().as_deref(),
                Some("imapmcp_session=first")
            );
            set(&service.0, key, "imapmcp_session=second").unwrap();
            assert_eq!(
                get(&service.0, key).unwrap().as_deref(),
                Some("imapmcp_session=second")
            );
            delete(&service.0, key).unwrap();
            assert_eq!(get(&service.0, key), Ok(None));
            // Forgetting what is not there is no error.
            delete(&service.0, key).unwrap();
        }

        /// An update in place: copies of this test binary at one path, each signed again ad hoc
        /// under another identifier, so each has a signature of its own, as each release has. The
        /// later build may not read what the earlier one saved; it signs in again (here: saves)
        /// and replaces the item without a prompt.
        #[cfg(target_os = "macos")]
        #[test]
        #[ignore = "uses the login keychain"]
        fn an_update_replaces_what_the_build_before_it_saved() {
            const STEP: &str = "POSTROOM_TEST_BUILD_STEP";
            const SERVICE: &str = "POSTROOM_TEST_BUILD_SERVICE";
            const NAME: &str =
                "secure_store::platform::tests::an_update_replaces_what_the_build_before_it_saved";
            let key = "https://postroom.example.test";
            if let (Ok(step), Ok(service)) = (std::env::var(STEP), std::env::var(SERVICE)) {
                // A build's own run, started by the test below.
                match step.as_str() {
                    "earlier" => set(&service, key, "imapmcp_session=earlier").unwrap(),
                    "later" => {
                        assert_eq!(
                            get(&service, key),
                            Err(
                                "This build of Postroom may not read what an earlier build saved."
                                    .to_owned()
                            )
                        );
                        set(&service, key, "imapmcp_session=fresh").unwrap();
                        assert_eq!(
                            get(&service, key).unwrap().as_deref(),
                            Some("imapmcp_session=fresh")
                        );
                    }
                    _ => delete(&service, key).unwrap(),
                }
                return;
            }
            let service = Service::new("update");
            let dir = std::env::temp_dir().join(format!("postroom-update-{}", std::process::id()));
            std::fs::create_dir_all(&dir).unwrap();
            let app = dir.join("Postroom");
            let run = |step: &str| {
                let _ = std::fs::remove_file(&app);
                std::fs::copy(std::env::current_exe().unwrap(), &app).unwrap();
                let identifier = format!("io.github.karbowiak.postroom.test.{step}");
                let signed = std::process::Command::new("/usr/bin/codesign")
                    .args(["--force", "-s", "-", "-i", &identifier])
                    .arg(&app)
                    .output()
                    .unwrap();
                let ran = std::process::Command::new(&app)
                    .args(["--ignored", "--exact", "--quiet", NAME])
                    .env(STEP, step)
                    .env(SERVICE, &service.0)
                    .output()
                    .unwrap();
                signed.status.success() && ran.status.success()
            };
            let earlier = run("earlier");
            let later = earlier && run("later");
            // The last build removes the item; this binary may not.
            let removed = run("remove");
            let _ = std::fs::remove_dir_all(&dir);
            assert!(earlier && later && removed, "service {}", service.0);
        }
    }
}

/// Android: `SecureStore.java` encrypts each value with a key in the Android Keystore and keeps it
/// in the app's private preferences.
#[cfg(target_os = "android")]
mod platform {
    const CLASS: &str = "io.github.karbowiak.postroom.secure.SecureStore";

    fn call(method: &str, arguments: &[&str]) -> Result<String, String> {
        crate::android::java(CLASS, method, arguments)
            .map_err(|error| format!("{}: {error}", super::UNAVAILABLE))
    }

    /// An empty answer is success; any other text says what failed.
    fn done(answer: String) -> Result<(), String> {
        if answer.is_empty() {
            Ok(())
        } else {
            Err(answer)
        }
    }

    pub fn available(_: &str) -> bool {
        matches!(call("available", &[]).as_deref(), Ok(""))
    }

    /// The answer is JSON: `{"value": …}`, `{}` when nothing is saved, or `{"error": …}`.
    pub fn get(_: &str, key: &str) -> Result<Option<String>, String> {
        let answer: serde_json::Value =
            serde_json::from_str(&call("get", &[key])?).map_err(|error| error.to_string())?;
        if let Some(error) = answer.get("error").and_then(|error| error.as_str()) {
            return Err(error.to_owned());
        }
        Ok(answer
            .get("value")
            .and_then(|value| value.as_str())
            .map(str::to_owned))
    }

    pub fn set(_: &str, key: &str, value: &str) -> Result<(), String> {
        done(call("set", &[key, value])?)
    }

    pub fn delete(_: &str, key: &str) -> Result<(), String> {
        done(call("delete", &[key])?)
    }
}

/// The web and iOS: no store.
#[cfg(not(any(
    target_os = "macos",
    target_os = "windows",
    target_os = "linux",
    target_os = "android"
)))]
mod platform {
    pub fn available(_: &str) -> bool {
        false
    }

    pub fn get(_: &str, _: &str) -> Result<Option<String>, String> {
        Err(super::UNAVAILABLE.to_owned())
    }

    pub fn set(_: &str, _: &str, _: &str) -> Result<(), String> {
        Err(super::UNAVAILABLE.to_owned())
    }

    pub fn delete(_: &str, _: &str) -> Result<(), String> {
        Err(super::UNAVAILABLE.to_owned())
    }
}
