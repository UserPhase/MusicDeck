use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
use tauri::{
    ipc::{InvokeBody, Request, Response},
    State, WebviewWindow,
};

pub(crate) const MAX_STREAM_OFFLINE_BYTES: u64 = 4 * 1024 * 1024 * 1024;
const MAX_IPC_FILE_BYTES: usize = 512 * 1024 * 1024;
const FOLDER_NAME: &str = "MusicDeck Offline";

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
struct Locations {
    active: Option<String>,
    folders: BTreeMap<String, PathBuf>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OfflineFile {
    pub(crate) folder_id: String,
    pub(crate) file_id: String,
}

#[derive(Serialize)]
pub(crate) struct LocationStatus {
    supported: bool,
    directory: Option<String>,
}

pub(crate) struct OfflineStorage {
    settings_path: PathBuf,
    locations: Mutex<Locations>,
}
pub(crate) type StorageState = Arc<Result<OfflineStorage, String>>;

fn storage_error(error: impl std::fmt::Display) -> String {
    format!("Could not access MusicDeck offline storage. {error}")
}

fn identifier() -> Result<String, String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(storage_error)?;
    Ok(bytes.map(|byte| format!("{byte:02x}")).concat())
}

fn valid_identifier(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn existing_file(path: &Path) -> Result<Option<fs::Metadata>, String> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_file() => Ok(Some(metadata)),
        Ok(_) => Err("Invalid offline audio file.".into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(storage_error(error)),
    }
}

impl OfflineStorage {
    pub(crate) fn open(config_dir: &Path) -> Result<Self, String> {
        let settings_path = config_dir.join("offline-storage.json");
        let locations = match fs::read(&settings_path) {
            Ok(data) => serde_json::from_slice(&data).map_err(storage_error)?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Locations::default(),
            Err(error) => return Err(storage_error(error)),
        };
        Ok(Self {
            settings_path,
            locations: Mutex::new(locations),
        })
    }

    fn location(&self) -> Result<LocationStatus, String> {
        let locations = self.locations.lock().map_err(storage_error)?;
        let directory = locations
            .active
            .as_ref()
            .and_then(|id| locations.folders.get(id));
        Ok(LocationStatus {
            supported: cfg!(target_os = "windows"),
            directory: directory.map(|path| display_path(path)),
        })
    }

    fn select(&self, parent: &Path) -> Result<(), String> {
        let parent = fs::canonicalize(parent).map_err(storage_error)?;
        let folder = parent.join(FOLDER_NAME);
        fs::create_dir_all(&folder).map_err(storage_error)?;
        let folder = fs::canonicalize(&folder).map_err(storage_error)?;
        if folder.parent() != Some(parent.as_path()) {
            return Err(
                "Choose a folder with a directly accessible MusicDeck Offline subfolder.".into(),
            );
        }
        let _probe = tempfile::NamedTempFile::new_in(&folder).map_err(storage_error)?;
        let mut current = self.locations.lock().map_err(storage_error)?;
        let mut next = current.clone();
        let id = match next.folders.iter().find(|(_, path)| *path == &folder) {
            Some((id, _)) => id.clone(),
            None => identifier()?,
        };
        next.folders.insert(id.clone(), folder);
        next.active = Some(id);

        let config_dir = self
            .settings_path
            .parent()
            .ok_or("Missing desktop config directory.")?;
        fs::create_dir_all(config_dir).map_err(storage_error)?;
        let mut settings = tempfile::NamedTempFile::new_in(config_dir).map_err(storage_error)?;
        serde_json::to_writer(settings.as_file_mut(), &next).map_err(storage_error)?;
        settings.as_file().sync_all().map_err(storage_error)?;
        settings
            .persist(&self.settings_path)
            .map_err(storage_error)?;
        *current = next;
        Ok(())
    }

    pub(crate) fn path_for(&self, file: &OfflineFile) -> Result<PathBuf, String> {
        if !valid_identifier(&file.folder_id) || !valid_identifier(&file.file_id) {
            return Err("Invalid offline audio reference.".into());
        }
        let locations = self.locations.lock().map_err(storage_error)?;
        let folder = locations
            .folders
            .get(&file.folder_id)
            .ok_or("Unknown offline audio folder.")?;
        if fs::canonicalize(folder).map_err(storage_error)? != *folder {
            return Err("The offline audio folder has changed on disk.".into());
        }
        Ok(folder.join(format!("{}.audio", file.file_id)))
    }

    pub(crate) fn reserve_write_target(&self) -> Result<Option<(OfflineFile, PathBuf)>, String> {
        let folder_id = self.locations.lock().map_err(storage_error)?.active.clone();
        let Some(folder_id) = folder_id else {
            return Ok(None);
        };
        let file = OfflineFile {
            folder_id,
            file_id: identifier()?,
        };
        let path = self.path_for(&file)?;
        Ok(Some((file, path)))
    }

    fn write(&self, bytes: &[u8]) -> Result<Option<OfflineFile>, String> {
        let Some((file, path)) = self.reserve_write_target()? else {
            return Ok(None);
        };
        if bytes.is_empty() || bytes.len() > MAX_IPC_FILE_BYTES {
            return Err("The offline audio file is empty or over 512 MiB.".into());
        }
        let folder = path.parent().ok_or("Missing offline audio folder.")?;
        let mut temporary = tempfile::NamedTempFile::new_in(folder).map_err(storage_error)?;
        temporary
            .write_all(bytes)
            .and_then(|()| temporary.as_file().sync_all())
            .map_err(storage_error)?;
        temporary.persist_noclobber(path).map_err(storage_error)?;
        Ok(Some(file))
    }

    fn read(&self, file: &OfflineFile) -> Result<Vec<u8>, String> {
        let path = self.path_for(file)?;
        let Some(stat) = existing_file(&path)? else {
            return Ok(Vec::new());
        };
        if stat.len() > MAX_IPC_FILE_BYTES as u64 {
            return Err("The offline audio file is over 512 MiB.".into());
        }
        let mut bytes = Vec::new();
        fs::File::open(path)
            .map_err(storage_error)?
            .take(MAX_IPC_FILE_BYTES as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(storage_error)?;
        if bytes.len() > MAX_IPC_FILE_BYTES {
            return Err("The offline audio file is over 512 MiB.".into());
        }
        Ok(bytes)
    }

    fn file_version(&self, file: &OfflineFile) -> Result<Option<String>, String> {
        let Some(stat) = existing_file(&self.path_for(file)?)? else {
            return Ok(None);
        };
        let modified = stat.modified().map_err(storage_error)?;
        let created = stat.created().ok();
        #[cfg(unix)]
        let identity = {
            use std::os::unix::fs::MetadataExt;
            (stat.dev(), stat.ino(), stat.ctime(), stat.ctime_nsec())
        };
        #[cfg(not(unix))]
        let identity = ();
        Ok(Some(format!("{identity:?}:{created:?}:{modified:?}:{}", stat.len())))
    }

    fn remove(&self, file: &OfflineFile) -> Result<(), String> {
        let path = self.path_for(file)?;
        if existing_file(&path)?.is_some() {
            match fs::remove_file(path) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(storage_error(error)),
            }
        }
        Ok(())
    }
}

fn display_path(path: &Path) -> String {
    let path = path.to_string_lossy();
    if let Some(unc) = path.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{unc}");
    }
    path.strip_prefix(r"\\?\").unwrap_or(&path).to_owned()
}

#[cfg(target_os = "windows")]
fn pick_folder(parent: isize) -> Result<Option<PathBuf>, String> {
    use std::{ffi::OsString, os::windows::ffi::OsStringExt};
    use windows::{
        core::{w, HRESULT},
        Win32::{
            Foundation::HWND,
            System::Com::{
                CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize,
                CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED,
            },
            UI::Shell::{
                FileOpenDialog, IFileOpenDialog, FOS_FORCEFILESYSTEM, FOS_PICKFOLDERS,
                SIGDN_FILESYSPATH,
            },
        },
    };

    // The blocking task owns this COM apartment and releases all dialog objects before uninitializing it.
    unsafe {
        CoInitializeEx(None, COINIT_APARTMENTTHREADED)
            .ok()
            .map_err(storage_error)?;
        let selected = (|| {
            let dialog: IFileOpenDialog =
                CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER)
                    .map_err(storage_error)?;
            dialog
                .SetTitle(w!("Choose offline download folder"))
                .map_err(storage_error)?;
            let options = dialog.GetOptions().map_err(storage_error)?;
            dialog
                .SetOptions(options | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM)
                .map_err(storage_error)?;
            if let Err(error) = dialog.Show(Some(HWND(parent as *mut std::ffi::c_void))) {
                if error.code() == HRESULT(0x800704c7u32 as i32) {
                    return Ok(None);
                }
                return Err(storage_error(error));
            }
            let item = dialog.GetResult().map_err(storage_error)?;
            let display = item
                .GetDisplayName(SIGDN_FILESYSPATH)
                .map_err(storage_error)?;
            let path = PathBuf::from(OsString::from_wide(display.as_wide()));
            CoTaskMemFree(Some(display.0.cast()));
            Ok(Some(path))
        })();
        CoUninitialize();
        selected
    }
}

fn storage_ref<'a>(storage: &'a State<'_, StorageState>) -> Result<&'a OfflineStorage, String> {
    match storage.inner().as_ref() {
        Ok(storage) => Ok(storage),
        Err(error) => Err(error.clone()),
    }
}

#[tauri::command]
pub(crate) fn desktop_offline_location(
    storage: State<'_, StorageState>,
) -> Result<LocationStatus, String> {
    storage_ref(&storage)?.location()
}

#[tauri::command]
pub(crate) async fn desktop_choose_offline_location(
    _window: WebviewWindow,
    storage: State<'_, StorageState>,
) -> Result<LocationStatus, String> {
    let storage = storage_ref(&storage)?;
    #[cfg(target_os = "windows")]
    {
        let parent = _window.hwnd().map_err(storage_error)?.0 as isize;
        let selected = tauri::async_runtime::spawn_blocking(move || pick_folder(parent))
            .await
            .map_err(storage_error)??;
        if let Some(folder) = selected {
            storage.select(&folder)?;
        }
    }
    storage.location()
}

#[tauri::command]
pub(crate) async fn desktop_write_offline_file(
    request: Request<'_>,
    storage: State<'_, StorageState>,
) -> Result<Option<OfflineFile>, String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("Expected binary offline audio.".into());
    };
    storage_ref(&storage)?.write(bytes)
}

#[tauri::command]
pub(crate) async fn desktop_read_offline_file(
    file: OfflineFile,
    storage: State<'_, StorageState>,
) -> Result<Response, String> {
    Ok(Response::new(storage_ref(&storage)?.read(&file)?))
}

#[tauri::command]
pub(crate) async fn desktop_offline_file_version(
    file: OfflineFile,
    storage: State<'_, StorageState>,
) -> Result<Option<String>, String> {
    storage_ref(&storage)?.file_version(&file)
}

#[tauri::command]
pub(crate) async fn desktop_remove_offline_file(
    file: OfflineFile,
    storage: State<'_, StorageState>,
) -> Result<(), String> {
    storage_ref(&storage)?.remove(&file)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selected_location_persists_and_old_downloads_can_still_be_played_and_removed() {
        let config = tempfile::tempdir().unwrap();
        let first = tempfile::tempdir().unwrap();
        let second = tempfile::tempdir().unwrap();
        let storage = OfflineStorage::open(config.path()).unwrap();
        assert!(storage.write(b"audio").unwrap().is_none());
        storage.select(first.path()).unwrap();
        let old_file = storage.write(b"old audio").unwrap().unwrap();
        assert_eq!(
            storage.path_for(&old_file).unwrap().parent().unwrap(),
            fs::canonicalize(first.path().join(FOLDER_NAME)).unwrap()
        );
        storage.select(second.path()).unwrap();
        let new_file = storage.write(b"new audio").unwrap().unwrap();
        assert_ne!(old_file.folder_id, new_file.folder_id);

        let reopened = OfflineStorage::open(config.path()).unwrap();
        assert_eq!(reopened.read(&old_file).unwrap(), b"old audio");
        assert_eq!(reopened.read(&new_file).unwrap(), b"new audio");
        reopened.remove(&old_file).unwrap();
        assert!(reopened.read(&old_file).unwrap().is_empty());
        assert_eq!(reopened.read(&new_file).unwrap(), b"new audio");
        let invalid = OfflineFile {
            file_id: "../outside".into(),
            ..new_file
        };
        assert!(reopened.remove(&invalid).is_err());
    }
}
