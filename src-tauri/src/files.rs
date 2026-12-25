use crate::{Res, err, on_path, python_tool};
use serde::Serialize;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::UNIX_EPOCH;

const MAX_OPEN: u64 = 10 * 1024 * 1024;
/// Notebooks carry their images inside them.
const MAX_NOTEBOOK: u64 = 10 * MAX_OPEN;
const MAX_HITS: usize = 300;
/// Longer lines are embedded images or minified code, not something to search.
const MAX_LINE: usize = 5000;
/// Where the app saves files downloaded from Kaggle; never searched or uploaded.
pub const OUTPUT_DIR: &str = "kaggle-output";

#[derive(Serialize)]
pub struct Entry {
    name: String,
    path: PathBuf,
    dir: bool,
}

#[derive(Serialize)]
pub struct Text {
    text: String,
    mtime: u64,
}

#[derive(Serialize)]
pub struct Hit {
    path: PathBuf,
    /// 0 when the file name itself matched.
    line: usize,
    text: String,
}

fn mtime(path: &Path) -> Res<u64> {
    let t = fs::metadata(path).and_then(|m| m.modified()).map_err(err)?;
    Ok(t.duration_since(UNIX_EPOCH).map_err(err)?.as_millis() as u64)
}

#[tauri::command(async)]
pub fn list_dir(path: PathBuf) -> Res<Vec<Entry>> {
    let mut out: Vec<Entry> = fs::read_dir(path)
        .map_err(err)?
        .flatten()
        .map(|e| Entry {
            name: e.file_name().to_string_lossy().into(),
            dir: e.path().is_dir(),
            path: e.path(),
        })
        .filter(|e| e.name != ".git" && e.name != "__pycache__")
        .collect();
    out.sort_by_key(|e| (!e.dir, e.name.to_lowercase()));
    Ok(out)
}

#[tauri::command(async)]
pub fn read_file(path: PathBuf) -> Res<Text> {
    let notebook = path.extension().is_some_and(|e| e == "ipynb");
    let max = if notebook { MAX_NOTEBOOK } else { MAX_OPEN };
    if fs::metadata(&path).map_err(err)?.len() > max {
        return Err(format!("This file is over {} MB, too large to open.", max >> 20));
    }
    let mtime = mtime(&path)?;
    let text = String::from_utf8(fs::read(&path).map_err(err)?)
        .map_err(|_| "This is a binary file, so it can't be shown as text.".to_string())?;
    Ok(Text { text, mtime })
}

/// Pass the `mtime` last seen to refuse overwriting a change made by another program.
#[tauri::command(async)]
pub fn write_file(path: PathBuf, text: String, expected: Option<u64>) -> Res<u64> {
    if let (Some(want), Ok(now)) = (expected, mtime(&path)) {
        if want != now {
            return Err("CHANGED_ON_DISK".into());
        }
    }
    fs::write(&path, text).map_err(err)?;
    mtime(&path)
}

#[tauri::command(async)]
pub fn create_entry(path: PathBuf, dir: bool) -> Res<()> {
    if dir {
        return fs::create_dir_all(path).map_err(err);
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(err)?;
    }
    fs::File::create_new(path).map(drop).map_err(err)
}

#[tauri::command(async)]
pub fn rename_entry(from: PathBuf, to: PathBuf) -> Res<()> {
    if to.symlink_metadata().is_ok() {
        return Err("Something with that name already exists.".into());
    }
    fs::rename(from, to).map_err(err)
}

#[tauri::command(async)]
pub fn trash_entry(path: PathBuf) -> Res<()> {
    let out = Command::new("gio").arg("trash").arg("--").arg(path).output().map_err(err)?;
    if out.status.success() {
        return Ok(());
    }
    Err(String::from_utf8_lossy(&out.stderr).trim().into())
}

/// Project files, skipping hidden folders, environments, caches and Kaggle downloads.
pub fn walk(dir: &Path, visit: &mut impl FnMut(&Path)) {
    let Ok(entries) = fs::read_dir(dir) else { return };
    let mut entries: Vec<_> = entries.flatten().collect();
    entries.sort_by_key(|e| e.file_name());
    for e in entries {
        let (name, path) = (e.file_name(), e.path());
        let Ok(kind) = e.file_type() else { continue };
        if kind.is_file() {
            visit(&path);
        } else if kind.is_dir() {
            let name = name.to_string_lossy();
            let skip = name.starts_with('.')
                || ["__pycache__", "node_modules", OUTPUT_DIR].contains(&&*name)
                || path.join("pyvenv.cfg").exists();
            if !skip {
                walk(&path, visit);
            }
        }
    }
}

#[tauri::command(async)]
pub fn search(root: PathBuf, query: String) -> Vec<Hit> {
    let needle = query.to_lowercase();
    let mut hits = Vec::new();
    if needle.is_empty() {
        return hits;
    }
    walk(&root, &mut |path| {
        if hits.len() >= MAX_HITS {
            return;
        }
        let rel = path.strip_prefix(&root).unwrap_or(path).to_string_lossy();
        if rel.to_lowercase().contains(&needle) {
            hits.push(Hit { path: path.into(), line: 0, text: String::new() });
        }
        if fs::metadata(path).map_or(true, |m| m.len() > MAX_OPEN) {
            return;
        }
        let Ok(text) = fs::read_to_string(path) else { return };
        for (i, line) in text.lines().enumerate() {
            if hits.len() < MAX_HITS && line.len() < MAX_LINE && line.to_lowercase().contains(&needle) {
                let text = line.trim().chars().take(200).collect();
                hits.push(Hit { path: path.into(), line: i + 1, text });
            }
        }
    });
    hits
}

#[tauri::command(async)]
pub fn create_project(parent: PathBuf, name: String, template: String) -> Res<PathBuf> {
    let (train, packages): (_, &[&str]) = match template.as_str() {
        "blank" => (include_str!("../templates/blank.py"), &[]),
        "neural-net" => (include_str!("../templates/neural-net.py"), &["scikit-learn", "torch"]),
        "tiny-gpt" => (include_str!("../templates/tiny-gpt.py"), &["torch"]),
        "classic-ml" => (include_str!("../templates/classic-ml.py"), &["scikit-learn"]),
        _ => return Err(format!("Unknown starter: {template}")),
    };
    let name = name.trim();
    if name.is_empty() || name.starts_with('.') || name.contains('/') {
        return Err("Use a project name without slashes or a leading dot.".into());
    }
    let root = parent.join(name);
    fs::create_dir_all(&parent).map_err(err)?;
    // create_dir fails if the folder exists, so an existing project is never overwritten.
    fs::create_dir(&root).map_err(|e| format!("Couldn't create {}: {e}", root.display()))?;
    fs::write(root.join("train.py"), train).map_err(err)?;
    fs::write(root.join("pyproject.toml"), pyproject(name, packages, has_gpu())).map_err(err)?;
    fs::write(root.join(".gitignore"), format!(".venv/\n__pycache__/\n{OUTPUT_DIR}/\n*.pt\n"))
        .map_err(err)?;
    Ok(root)
}

/// A GPU that PyTorch's `cuda` checks can see. Intel graphics have builds too, but not for those.
fn has_gpu() -> bool {
    on_path("nvidia-smi") || on_path("rocm_agent_enumerator")
}

fn pyproject(name: &str, packages: &[&str], gpu: bool) -> String {
    let slug: String = name
        .to_lowercase()
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("-");
    let slug = if slug.is_empty() { "model" } else { &slug };
    let list: String = packages.iter().map(|p| format!("    \"{p}\",\n")).collect();
    let list = if list.is_empty() { list } else { format!("\n{list}") };
    // ML packages support new Python releases months late, hence the upper limit.
    let mut text = format!(
        "[project]\nname = \"{slug}\"\nversion = \"0.1.0\"\nrequires-python = \">=3.11,<3.14\"\ndependencies = [{list}]\n"
    );
    if packages.contains(&"torch") && !gpu {
        text += r#"
# Made on a computer without an NVIDIA or AMD GPU, so this picks PyTorch's much smaller
# CPU build. To use a GPU on another computer, delete everything below.
[tool.uv.sources]
torch = { index = "pytorch-cpu" }

[[tool.uv.index]]
name = "pytorch-cpu"
url = "https://download.pytorch.org/whl/cpu"
explicit = true
"#;
    }
    text
}

#[tauri::command(async)]
pub fn format_python(text: String) -> Res<String> {
    let mut child = python_tool("ruff")?
        .args(["format", "-"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(err)?;
    let mut stdin = child.stdin.take().unwrap();
    // Written from a thread so a large file can't deadlock against ruff's output.
    let writer = std::thread::spawn(move || stdin.write_all(text.as_bytes()));
    let out = child.wait_with_output().map_err(err)?;
    let _ = writer.join();
    if out.status.success() {
        return String::from_utf8(out.stdout).map_err(err);
    }
    Err(String::from_utf8_lossy(&out.stderr).trim().into())
}

#[derive(Serialize)]
pub struct PythonEnv {
    uv: bool,
    /// The project's own interpreter, once set up.
    python: PathBuf,
    ready: bool,
    /// What the project asks for, to show before installing.
    packages: Vec<String>,
    /// The shell command that sets the project up.
    setup: String,
}

/// How `uv` should prepare a project. Notebooks also need Jupyter's Python kernel.
#[tauri::command(async)]
pub fn python_env(root: PathBuf, notebook: bool) -> PythonEnv {
    let project = fs::read_to_string(root.join("pyproject.toml"))
        .ok()
        .and_then(|t| t.parse::<toml::Table>().ok())
        .and_then(|t| t.get("project")?.as_table().cloned());
    let packages: Vec<String> = match &project {
        Some(p) => p
            .get("dependencies")
            .and_then(|d| d.as_array())
            .map(|d| d.iter().filter_map(|v| v.as_str()).map(Into::into).collect())
            .unwrap_or_default(),
        None => fs::read_to_string(root.join("requirements.txt"))
            .unwrap_or_default()
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty() && !l.starts_with('#'))
            .map(Into::into)
            .collect(),
    };
    let setup = if project.is_some() {
        if notebook { "uv add --dev ipykernel" } else { "uv sync" }.into()
    } else {
        // Folders without a pyproject.toml keep their layout: uv fills a .venv and adds no files.
        let from = if packages.is_empty() { "" } else { " -r requirements.txt" };
        let kernel = if notebook { " ipykernel" } else { "" };
        let backend = if has_gpu() { "auto" } else { "cpu" };
        format!(
            "set -e; [ -x .venv/bin/python ] || uv venv --python 3.13 .venv; \
             uv pip install --python .venv --torch-backend={backend}{from}{kernel}"
        )
    };
    let python = root.join(".venv/bin/python");
    let has_kernel = || {
        fs::read_dir(root.join(".venv/lib"))
            .is_ok_and(|mut d| d.any(|v| v.is_ok_and(|v| v.path().join("site-packages/ipykernel").exists())))
    };
    PythonEnv { uv: on_path("uv"), ready: python.exists() && (!notebook || has_kernel()), python, packages, setup }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn write_refuses_to_clobber_outside_changes() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("a.py");
        let first = write_file(p.clone(), "x = 1\n".into(), None).unwrap();
        assert!(write_file(p.clone(), "x = 2\n".into(), Some(first)).is_ok());
        let stale = write_file(p.clone(), "x = 3\n".into(), Some(first - 1));
        assert_eq!(stale.unwrap_err(), "CHANGED_ON_DISK");
        assert_eq!(fs::read_to_string(p).unwrap(), "x = 2\n");
    }

    #[test]
    fn projects_are_described_for_uv() {
        let dir = tempfile::tempdir().unwrap();
        let root = create_project(dir.path().into(), "Été / 2".replace(" / ", " "), "tiny-gpt".into()).unwrap();
        let env = python_env(root.clone(), true);
        assert_eq!((env.packages, env.ready), (vec!["torch".to_string()], false));
        assert_eq!(env.setup, "uv add --dev ipykernel");
        assert!(pyproject("Été 2", &["torch"], false).contains("name = \"t-2\""));
        assert!(pyproject("日本", &["torch"], false).contains("name = \"model\""));
        assert!(!pyproject("a", &["torch"], true).contains("pytorch-cpu"));
        fs::remove_file(root.join("pyproject.toml")).unwrap();
        fs::write(root.join("requirements.txt"), "# tools\nnumpy\n").unwrap();
        let env = python_env(root, false);
        assert_eq!(env.packages, ["numpy"]);
        assert!(env.setup.contains("-r requirements.txt"));
    }

    #[test]
    fn projects_are_created_once_and_searchable() {
        let dir = tempfile::tempdir().unwrap();
        let make = |n: &str| create_project(dir.path().into(), n.into(), "tiny-gpt".into());
        let root = make("My GPT").unwrap();
        assert!(make("My GPT").is_err());
        assert!(make("../escape").is_err());
        fs::create_dir_all(root.join(".venv")).unwrap();
        fs::write(root.join(".venv/x.py"), "import torch").unwrap();
        let hits = search(root.clone(), "IMPORT TORCH".into());
        assert!(!hits.is_empty());
        assert!(hits.iter().all(|h| h.path == root.join("train.py")));
        assert_eq!(search(root, "train".into())[0].line, 0);
    }
}
