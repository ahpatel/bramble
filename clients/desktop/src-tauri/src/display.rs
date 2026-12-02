//! The OS text size, which Settings' Text size follows under "System"; see
//! docs/display-accessibility.md. Windows has one (Accessibility, Text size: 100% to 225%), and so
//! does GNOME (Large Text, the `text-scaling-factor` setting), read through the desktop portal.
//! Nothing on macOS reaches an app, so it is always 1 there. The page asks once with the command,
//! then listens for the event.

use serde::Serialize;
use tauri::{AppHandle, Emitter};

const EVENT: &str = "display-settings";

#[derive(Serialize, Clone, Copy)]
#[serde(rename_all = "camelCase")]
pub struct DisplaySettings {
    text_scale: f64,
}

impl DisplaySettings {
    fn new(text_scale: f64) -> Self {
        // A broken or missing value reads as the default size, never as no text.
        let text_scale = if text_scale.is_finite() && text_scale > 0.0 {
            text_scale
        } else {
            1.0
        };
        Self { text_scale }
    }
}

#[tauri::command]
pub fn display_settings() -> DisplaySettings {
    DisplaySettings::new(platform::text_scale())
}

/// Settings' Text size when it is a step, for the macOS AutoFill sheet, which draws itself and reads
/// it from the shared container; `None` for System. Nothing else on the desktop draws outside the
/// webview, so elsewhere there is nothing to tell.
#[tauri::command]
pub fn display_share_text_size(scale: Option<f64>) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    if let Some(dir) = crate::autofill_provider::group_dir() {
        return write_text_size(&dir, scale);
    }
    let _ = scale;
    Ok(())
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn write_text_size(dir: &std::path::Path, scale: Option<f64>) -> Result<(), String> {
    let path = dir.join("display.json");
    match scale {
        Some(scale) => {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
            std::fs::write(&path, serde_json::json!({ "textScale": scale }).to_string())
                .map_err(|e| e.to_string())
        }
        None => match std::fs::remove_file(&path) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
            _ => Ok(()),
        },
    }
}

/// Tell every window when the OS text size changes. Once, at setup.
pub fn watch(app: &AppHandle) {
    let app = app.clone();
    platform::watch(move |scale| {
        let _ = app.emit(EVENT, DisplaySettings::new(scale));
    });
}

#[cfg(windows)]
mod platform {
    use windows::{
        core::{IInspectable, Ref},
        Foundation::TypedEventHandler,
        UI::ViewManagement::UISettings,
    };

    pub fn text_scale() -> f64 {
        UISettings::new()
            .and_then(|settings| settings.TextScaleFactor())
            .unwrap_or(1.0)
    }

    pub fn watch(report: impl Fn(f64) + Send + Sync + 'static) {
        let Ok(settings) = UISettings::new() else {
            return;
        };
        let handler =
            TypedEventHandler::new(move |sender: Ref<UISettings>, _: Ref<IInspectable>| {
                if let Some(settings) = sender.as_ref() {
                    report(settings.TextScaleFactor()?);
                }
                Ok(())
            });
        // The event lives as long as the object it was added to, which is the app's lifetime.
        if settings.TextScaleFactorChanged(&handler).is_ok() {
            std::mem::forget(settings);
        }
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use zbus::{
        blocking::{Connection, Proxy},
        zvariant::{OwnedValue, Value},
    };

    const NAMESPACE: &str = "org.gnome.desktop.interface";
    const KEY: &str = "text-scaling-factor";

    fn settings(connection: &Connection) -> zbus::Result<Proxy<'_>> {
        Proxy::new(
            connection,
            "org.freedesktop.portal.Desktop",
            "/org/freedesktop/portal/desktop",
            "org.freedesktop.portal.Settings",
        )
    }

    /// The older `Read` wraps the value in a second variant.
    fn number(value: &Value) -> Option<f64> {
        match value {
            Value::F64(n) => Some(*n),
            Value::Value(inner) => number(inner),
            _ => None,
        }
    }

    pub fn text_scale() -> f64 {
        let read = || -> Option<f64> {
            let connection = Connection::session().ok()?;
            let proxy = settings(&connection).ok()?;
            let value: OwnedValue = proxy
                .call("ReadOne", &(NAMESPACE, KEY))
                .or_else(|_| proxy.call("Read", &(NAMESPACE, KEY)))
                .ok()?;
            number(&value)
        };
        read().unwrap_or(1.0)
    }

    pub fn watch(report: impl Fn(f64) + Send + Sync + 'static) {
        std::thread::spawn(move || {
            let Ok(connection) = Connection::session() else {
                return;
            };
            let Ok(proxy) = settings(&connection) else {
                return;
            };
            let Ok(changes) = proxy.receive_signal("SettingChanged") else {
                return;
            };
            for message in changes {
                let Ok((namespace, key, value)) =
                    message.body().deserialize::<(String, String, OwnedValue)>()
                else {
                    continue;
                };
                if namespace == NAMESPACE && key == KEY {
                    if let Some(scale) = number(&value) {
                        report(scale);
                    }
                }
            }
        });
    }
}

#[cfg(not(any(windows, target_os = "linux")))]
mod platform {
    pub fn text_scale() -> f64 {
        1.0
    }

    pub fn watch(_report: impl Fn(f64) + Send + Sync + 'static) {}
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_unusable_scale_is_the_default_size() {
        for bad in [0.0, -1.0, f64::NAN, f64::INFINITY] {
            assert_eq!(DisplaySettings::new(bad).text_scale, 1.0);
        }
        assert_eq!(DisplaySettings::new(1.5).text_scale, 1.5);
    }

    #[test]
    fn a_chosen_size_is_left_for_the_autofill_sheet_and_system_removes_it() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("display.json");
        write_text_size(dir.path(), Some(2.5)).unwrap();
        assert_eq!(
            std::fs::read_to_string(&file).unwrap(),
            r#"{"textScale":2.5}"#
        );
        write_text_size(dir.path(), None).unwrap();
        assert!(!file.exists());
        // Already System: nothing to remove, and nothing wrong.
        write_text_size(dir.path(), None).unwrap();
    }

    #[test]
    fn serializes_as_the_page_reads_it() {
        let json = serde_json::to_string(&DisplaySettings::new(2.25)).unwrap();
        assert_eq!(json, r#"{"textScale":2.25}"#);
    }
}
