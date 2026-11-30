use std::env;
use std::path::{Path, PathBuf};

pub(crate) fn configured_command(key: &str) -> Option<String> {
    let value = env::var(key).ok()?;
    let value = value.trim().trim_matches('"').trim();
    if value.is_empty() {
        return None;
    }
    if value.contains(['/', '\\']) {
        return std::path::absolute(value).ok().map(path_string);
    }
    Some(value.to_owned())
}

pub(crate) fn spotdl_command() -> String {
    configured_command("SPOTDL_PATH")
        .or_else(|| local_venv().map(|bin| path_string(bin.join(executable("spotdl")))))
        .unwrap_or_else(|| "spotdl".into())
}

pub(crate) fn python_command(spotdl: Option<&str>) -> String {
    let name = if cfg!(windows) { "python" } else { "python3" };
    let binary = executable("python");
    configured_command("PYTHON_PATH")
        .or_else(|| {
            let bin = Path::new(spotdl?)
                .parent()
                .filter(|dir| dir.is_absolute())?;
            let path = bin.join(&binary);
            path.is_file().then(|| path_string(path))
        })
        .or_else(|| local_venv().map(|bin| path_string(bin.join(binary))))
        .unwrap_or_else(|| name.into())
}

pub(crate) fn ffmpeg_command() -> String {
    configured_command("FFMPEG_PATH").unwrap_or_else(|| media_command("ffmpeg"))
}

pub(crate) fn ffprobe_command(ffmpeg: &str) -> String {
    configured_command("FFPROBE_PATH")
        .or_else(|| {
            let bin = Path::new(ffmpeg).parent().filter(|dir| dir.is_absolute())?;
            let path = bin.join(executable("ffprobe"));
            path.is_file().then(|| path_string(path))
        })
        .unwrap_or_else(|| media_command("ffprobe"))
}

fn executable(name: &str) -> String {
    if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.into()
    }
}

fn path_string(path: PathBuf) -> String {
    path.to_string_lossy().into_owned()
}

fn venv_bin(venv: &Path) -> Option<PathBuf> {
    let bin = venv.join(if cfg!(windows) { "Scripts" } else { "bin" });
    (venv.join("pyvenv.cfg").is_file()
        && bin.join(executable("spotdl")).is_file()
        && bin.join(executable("python")).is_file())
    .then_some(bin)
}

fn local_venv() -> Option<PathBuf> {
    if let Some(bin) = env::var_os("VIRTUAL_ENV")
        .and_then(|path| std::path::absolute(path).ok())
        .and_then(|path| venv_bin(&path))
    {
        return Some(bin);
    }
    let cwd = env::current_dir().ok()?;
    let checkout = cwd.ancestors().find(|path| {
        path.join("server-rust/requirements.txt").is_file()
            && path.join("webapp/package.json").is_file()
    })?;
    checkout_venv(checkout)
}

fn checkout_venv(checkout: &Path) -> Option<PathBuf> {
    venv_bin(&checkout.join(".venv")).or_else(|| {
        std::fs::read_dir(checkout.join(".tmp"))
            .ok()?
            .filter_map(Result::ok)
            .filter_map(|entry| {
                let name = entry.file_name();
                let version: Vec<u32> = name
                    .to_str()?
                    .strip_prefix("spotdl-")?
                    .split('.')
                    .map(str::parse)
                    .collect::<Result<_, _>>()
                    .ok()?;
                let [major, minor, patch] = version.as_slice() else {
                    return None;
                };
                Some(((*major, *minor, *patch), venv_bin(&entry.path())?))
            })
            .max_by_key(|(version, _)| *version)
            .map(|(_, bin)| bin)
    })
}

fn media_command(name: &str) -> String {
    #[cfg(windows)]
    {
        let binary = executable(name);
        if let Some(path) = env::var_os("PATH").and_then(|value| {
            env::split_paths(&value)
                .filter(|dir| dir.is_absolute())
                .map(|dir| dir.join(&binary))
                .find(|candidate| candidate.is_file())
        }) {
            return path_string(path);
        }
        let home = env::home_dir();
        let local = env::var_os("LOCALAPPDATA").map(PathBuf::from);
        let home_local = home.as_ref().map(|dir| dir.join("AppData/Local"));
        if let Some(path) = [local.as_deref(), home_local.as_deref()]
            .into_iter()
            .flatten()
            .map(|dir| dir.join("Microsoft/WinGet/Links").join(&binary))
            .chain(std::iter::once(Path::new(r"C:\ffmpeg\bin").join(&binary)))
            .chain(home.iter().map(|dir| dir.join(".spotdl").join(&binary)))
            .find(|candidate| candidate.is_file())
        {
            return path_string(path);
        }
    }
    name.into()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_complete_project_virtualenvs_in_version_order() {
        let directory = tempfile::tempdir().unwrap();
        let make_venv = |name: &str| {
            let venv = directory.path().join(name);
            let bin = venv.join(if cfg!(windows) { "Scripts" } else { "bin" });
            std::fs::create_dir_all(&bin).unwrap();
            std::fs::write(venv.join("pyvenv.cfg"), "").unwrap();
            std::fs::write(bin.join(executable("spotdl")), "").unwrap();
            std::fs::write(bin.join(executable("python")), "").unwrap();
            bin
        };
        make_venv(".tmp/spotdl-4.9.0");
        let latest = make_venv(".tmp/spotdl-4.10.0");
        let incomplete = make_venv(".tmp/spotdl-5.0.0");
        std::fs::remove_file(incomplete.join(executable("python"))).unwrap();
        assert_eq!(checkout_venv(directory.path()), Some(latest));
        let standard = make_venv(".venv");
        assert_eq!(checkout_venv(directory.path()), Some(standard));
    }
}
