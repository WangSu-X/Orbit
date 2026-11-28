#[cfg(mobile)]
mod accounts;
#[cfg(desktop)]
mod desktop;
mod pinned_socket;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default().manage(pinned_socket::PinnedSockets::default());

    #[cfg(desktop)]
    desktop::run(builder);

    #[cfg(mobile)]
    builder
        .invoke_handler(tauri::generate_handler![
            pinned_socket::open_pinned_socket,
            pinned_socket::write_pinned_socket,
            accounts::read_native_accounts,
            accounts::write_native_accounts
        ])
        .run(tauri::generate_context!())
        .expect("could not initialize Orbit");
}
