use serde::Serialize;
use tauri::{AppHandle, Emitter, EventTarget};

#[cfg(target_os = "macos")]
pub mod macos;
#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub use self::windows::PetInput;

#[derive(Clone, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum PetAction {
    #[cfg(target_os = "macos")]
    Key {
        code: String,
        down: bool,
    },
    #[cfg(windows)]
    BackgroundKey {
        code: String,
        down: bool,
    },
    Mouse {
        dx: f64,
        dy: f64,
    },
    Activity,
    Reset,
}

impl PetAction {
    fn emit(&self, app: &AppHandle) {
        let _ = app.emit_to(EventTarget::window("main"), "pet-input", self);
    }
}
