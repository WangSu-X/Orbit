use std::fs::{self, File};
use std::io::{self, Write};
use std::path::PathBuf;

use tauri::{AppHandle, Manager};

fn account_file(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|path| path.join("accounts.json"))
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub fn read_native_accounts(app: AppHandle) -> Result<Option<String>, String> {
    match fs::read_to_string(account_file(&app)?) {
        Ok(accounts) => Ok(Some(accounts)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

#[tauri::command]
pub fn write_native_accounts(app: AppHandle, accounts: String) -> Result<(), String> {
    let path = account_file(&app)?;
    let staging = path.with_extension("tmp");
    let write = || -> io::Result<()> {
        fs::create_dir_all(path.parent().expect("accounts path has a parent"))?;
        let mut file = File::create(&staging)?;
        file.write_all(accounts.as_bytes())?;
        file.sync_all()?;
        fs::rename(&staging, &path)
    };
    write().map_err(|error| error.to_string())
}
