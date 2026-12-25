mod files;
mod kaggle;
mod kernel;
mod lsp;
mod pty;

use std::process::Command;

pub type Res<T> = Result<T, String>;

pub fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

pub fn on_path(name: &str) -> bool {
    std::env::var_os("PATH")
        .is_some_and(|p| std::env::split_paths(&p).any(|d| d.join(name).is_file()))
}

/// A Python tool from PATH, or fetched on first use through `uvx`.
pub fn python_tool(name: &str) -> Res<Command> {
    if on_path(name) {
        return Ok(Command::new(name));
    }
    if on_path("uvx") {
        let mut c = Command::new("uvx");
        c.arg(name);
        return Ok(c);
    }
    Err(format!("Install uv or {name} to use this."))
}

/// Makes `import yantra` work in every Python this app starts.
fn install_python_package() {
    let data = std::env::var_os("XDG_DATA_HOME").map(std::path::PathBuf::from).or_else(|| {
        std::env::var_os("HOME").map(|h| std::path::Path::new(&h).join(".local/share"))
    });
    let Some(dir) = data.map(|d| d.join("lab.kritrim.yantra/python")) else { return };
    let written = std::fs::create_dir_all(&dir)
        .and_then(|_| std::fs::write(dir.join("yantra.py"), kaggle::PACKAGE));
    if let Err(e) = written {
        eprintln!("The yantra Python package is unavailable: {e}");
        return;
    }
    let existing = std::env::var_os("PYTHONPATH").unwrap_or_default();
    let dirs = [dir].into_iter().chain(std::env::split_paths(&existing).filter(|p| !p.as_os_str().is_empty()));
    if let Ok(joined) = std::env::join_paths(dirs) {
        // SAFETY: called before anything else runs, so no thread can be reading the environment.
        unsafe { std::env::set_var("PYTHONPATH", joined) };
    }
}

fn main() {
    // Apps started from a desktop launcher often miss ~/.local/bin, where uv and kaggle live.
    if let (Some(home), Some(path)) = (std::env::var_os("HOME"), std::env::var_os("PATH")) {
        let local = std::path::Path::new(&home).join(".local/bin");
        let dirs = std::env::split_paths(&path).chain([local]);
        if let Ok(joined) = std::env::join_paths(dirs) {
            // SAFETY: nothing else is running yet, so no thread can be reading the environment.
            unsafe { std::env::set_var("PATH", joined) };
        }
    }

    install_python_package();

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(pty::Ptys::default())
        .manage(lsp::Lsp::default())
        .manage(kernel::Kernels::default())
        .invoke_handler(tauri::generate_handler![
            files::list_dir,
            files::read_file,
            files::write_file,
            files::create_entry,
            files::rename_entry,
            files::trash_entry,
            files::search,
            files::create_project,
            files::format_python,
            files::python_env,
            pty::pty_open,
            pty::pty_write,
            pty::pty_resize,
            pty::pty_kill,
            lsp::lsp_start,
            lsp::lsp_send,
            kernel::kernel_start,
            kernel::kernel_send,
            kernel::kernel_stop,
            kaggle::kaggle,
            kaggle::kaggle_push,
            kaggle::open_kaggle,
        ])
        .run(tauri::generate_context!())
        .expect("could not start Yantra");
}
