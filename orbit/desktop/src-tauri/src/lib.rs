#[cfg(desktop)]
mod desktop;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();

    #[cfg(desktop)]
    desktop::run(builder);

    #[cfg(mobile)]
    builder
        .run(tauri::generate_context!())
        .expect("could not initialize Orbit");
}
