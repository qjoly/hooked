//! One app per Windows session. A second launch (a double click on the exe, the Start menu)
//! asks the first to come forward and exits, instead of adding a second process and a second tray
//! icon. `HOOKED_MULTI_INSTANCE=1` turns the guard off, for tests that need two apps side by side.
//! Other platforms already keep one instance per app.

#[cfg(windows)]
mod imp {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use windows_sys::Win32::Foundation::{ERROR_ALREADY_EXISTS, GetLastError, WAIT_OBJECT_0};
    use windows_sys::Win32::System::Threading::{
        CreateEventW, CreateMutexW, INFINITE, OpenMutexW, OpenProcess, SetEvent,
        WaitForSingleObject,
    };

    /// The standard right to wait on an object, which is all a look at the mutex needs.
    const SYNCHRONIZE: u32 = 0x0010_0000;

    const MUTEX: &str = "Local\\dev.qjoly.hooked-rune.single";
    const EVENT: &str = "Local\\dev.qjoly.hooked-rune.open";

    /// The event the running app waits on, as a raw handle; 0 until this process is the one.
    static EVENT_HANDLE: AtomicUsize = AtomicUsize::new(0);

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain([0]).collect()
    }

    /// True when this process is the app to run. False when another one runs: it was told to come
    /// forward and this one has nothing left to do. The handles stay open until the process ends,
    /// which is what holds the name.
    pub fn acquire() -> bool {
        wait_for_updated_app();
        if std::env::var_os("HOOKED_MULTI_INSTANCE").is_some() {
            crate::tray::trace("single: guard off (HOOKED_MULTI_INSTANCE)");
            return true;
        }
        // The names are built first and kept alive on purpose: a temporary freed between a Win32
        // call and `GetLastError` can overwrite the error, which is what hid a running instance.
        let (mutex_name, event_name) = (wide(MUTEX), wide(EVENT));
        // SAFETY: the names are NUL-terminated and outlive the calls; the security attributes are
        // null (the defaults).
        unsafe {
            // The event first: a second launch that sees the mutex is sure to find it.
            let event = CreateEventW(std::ptr::null(), 0, 0, event_name.as_ptr());
            if event.is_null() {
                crate::tray::trace(&format!("single: no guard, event error {}", GetLastError()));
                return true;
            }
            // A running instance holds the mutex, and opening it is a plain yes or no.
            if !OpenMutexW(SYNCHRONIZE, 0, mutex_name.as_ptr()).is_null() {
                crate::tray::trace("single: another instance runs, asking it to come forward");
                SetEvent(event);
                return false;
            }
            let mutex = CreateMutexW(std::ptr::null(), 0, mutex_name.as_ptr());
            let error = GetLastError();
            if mutex.is_null() {
                crate::tray::trace(&format!("single: no guard, mutex error {error}"));
                return true;
            }
            // Two launches that both found the mutex missing: the later one sees it exist here.
            if error == ERROR_ALREADY_EXISTS {
                crate::tray::trace("single: another instance runs, asking it to come forward");
                SetEvent(event);
                return false;
            }
            crate::tray::trace("single: guard taken");
            EVENT_HANDLE.store(event as usize, Ordering::Relaxed);
        }
        true
    }

    /// An app started by an update (`HOOKED_UPDATE_FROM` holds the pid of the one that started it)
    /// waits for that one to be gone, which is when the single-instance name is free again.
    fn wait_for_updated_app() {
        let Some(pid) = std::env::var("HOOKED_UPDATE_FROM")
            .ok()
            .and_then(|p| p.parse::<u32>().ok())
        else {
            return;
        };
        // SAFETY: a plain handle to a process, waited on once, with a time limit.
        unsafe {
            let process = OpenProcess(SYNCHRONIZE, 0, pid);
            if !process.is_null() {
                WaitForSingleObject(process, 15_000);
            }
        }
    }

    /// Brings the window up each time a later launch asks for it.
    pub fn serve() {
        let event = EVENT_HANDLE.load(Ordering::Relaxed);
        if event == 0 {
            return;
        }
        std::thread::spawn(move || {
            // SAFETY: the handle is a live event that this process never closes.
            while unsafe { WaitForSingleObject(event as _, INFINITE) } == WAIT_OBJECT_0 {
                crate::tray::trace("single: a later launch asked to come forward");
                if let Some(h) = crate::app::HANDLE.get() {
                    h.open();
                }
            }
        });
    }
}

#[cfg(windows)]
pub use imp::{acquire, serve};

#[cfg(not(windows))]
pub fn acquire() -> bool {
    true
}

#[cfg(not(windows))]
pub fn serve() {}
