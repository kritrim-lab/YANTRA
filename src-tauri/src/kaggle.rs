//! Everything goes through the official `kaggle` CLI, so sign-in and tokens stay with it.
use crate::files::walk;
use crate::{Res, err};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

const META: &str = "kernel-metadata.json";
/// The `yantra` Python package, which travels with projects that import it.
pub const PACKAGE: &str = include_str!("yantra.py");

#[tauri::command(async)]
pub fn kaggle(args: Vec<String>) -> Res<String> {
    let out = Command::new("kaggle").args(args).output().map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => "KAGGLE_MISSING".to_string(),
        _ => e.to_string(),
    })?;
    let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
    if out.status.success() {
        return Ok(stdout);
    }
    let all = format!("{stdout}\n{}", String::from_utf8_lossy(&out.stderr));
    let useful: Vec<_> = all
        .lines()
        .filter(|l| !l.trim().is_empty() && !l.contains("outdated `kaggle` version"))
        .collect();
    Err(useful.join("\n"))
}

#[derive(Serialize, Debug, PartialEq)]
pub struct Pushed {
    /// owner/slug/version
    kernel: String,
    note: Option<String>,
}

/// Uploads the project described by its kernel-metadata.json and starts it on Kaggle.
#[tauri::command(async)]
pub fn kaggle_push(root: PathBuf) -> Res<Pushed> {
    let raw = fs::read_to_string(root.join(META)).map_err(|e| format!("{META}: {e}"))?;
    let mut meta: Value = serde_json::from_str(&raw).map_err(|e| format!("{META}: {e}"))?;
    let entry = meta["code_file"].as_str().unwrap_or_default().to_string();
    let source = fs::read_to_string(root.join(&entry)).map_err(|e| format!("{entry}: {e}"))?;
    let notebook = entry.ends_with(".ipynb");
    let mut files = python_files(&root);
    if files.values().chain([&source]).any(|t| uses_package(t)) {
        files.entry("yantra.py".into()).or_insert_with(|| PACKAGE.into());
    }
    let alone = files.keys().all(|f| *f == entry);
    let body = if alone {
        source
    } else if notebook {
        with_files(&source, &files)?
    } else {
        bundle(&files, &entry)
    };

    let stage = tempfile::tempdir().map_err(err)?;
    let file = if notebook { "main.ipynb" } else { "main.py" };
    meta["code_file"] = json!(file);
    meta["kernel_type"] = json!(if notebook { "notebook" } else { "script" });
    fs::write(stage.path().join(file), body).map_err(err)?;
    fs::write(stage.path().join(META), meta.to_string()).map_err(err)?;

    let mut args: Vec<String> = ["kernels", "push", "-p"].map(Into::into).into();
    args.push(stage.path().to_string_lossy().into());
    if let Some(minutes) = meta["yantra_time_limit_minutes"].as_u64().filter(|m| *m > 0) {
        args.extend(["-t".into(), (minutes * 60).to_string()]);
    }
    let out = kaggle(args)?;
    parse_push(&out)
}

/// `kaggle kernels push` exits 0 even when Kaggle rejects the push, so its text is the result.
fn parse_push(out: &str) -> Res<Pushed> {
    let kernel = out.lines().find_map(|l| {
        let version = l.strip_prefix("Kernel version ")?.split(' ').next()?;
        let path = l.split("/code/").nth(1)?.split(['?', '#', ' ']).next()?;
        let mut parts = path.split('/');
        Some(format!("{}/{}/{}", parts.next()?, parts.next()?, version.parse::<u32>().ok()?))
    });
    let Some(kernel) = kernel else { return Err(out.trim().into()) };
    let warnings: Vec<_> = out
        .lines()
        .filter(|l| l.starts_with("The following are not valid"))
        .collect();
    Ok(Pushed { kernel, note: (!warnings.is_empty()).then(|| warnings.join("\n")) })
}

fn python_files(root: &Path) -> BTreeMap<String, String> {
    let mut files = BTreeMap::new();
    walk(root, &mut |p| {
        if p.extension().is_some_and(|e| e == "py") {
            if let (Ok(rel), Ok(text)) = (p.strip_prefix(root), fs::read_to_string(p)) {
                files.insert(rel.to_string_lossy().into(), text);
            }
        }
    });
    files
}

/// Matches both Python source and the JSON around it in a notebook.
fn uses_package(text: &str) -> bool {
    text.contains("import yantra") || text.contains("from yantra import")
}

/// Kaggle accepts one source file per push, so the project's other files travel inside it as Python.
fn unpack(files: &BTreeMap<String, String>) -> String {
    format!(
        r#"# Added by Yantra: unpacks the project's Python files so they can be imported.
import json, pathlib, sys

root = pathlib.Path("/tmp/yantra-project")
for name, text in json.loads({files}).items():
    path = root / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
"#,
        files = literal(&serde_json::to_string(files).unwrap()),
    )
}

/// A JSON string literal is also a valid Python one.
fn literal(v: &str) -> String {
    serde_json::to_string(v).unwrap()
}

fn bundle(files: &BTreeMap<String, String>, entry: &str) -> String {
    format!(
        r#"{unpack}
import runpy

entry = root / {entry}
# The package sits in the root, and Python looks for a script's imports beside the script.
sys.path[:0] = [str(entry.parent), str(root)]
sys.argv = [str(entry)]
runpy.run_path(str(entry), run_name="__main__")
"#,
        unpack = unpack(files),
        entry = literal(entry),
    )
}

/// Adds a first cell to a notebook that unpacks the project's files.
fn with_files(notebook: &str, files: &BTreeMap<String, String>) -> Res<String> {
    let mut book: Value = serde_json::from_str(notebook).map_err(err)?;
    let mut cell = json!({
        "cell_type": "code", "execution_count": null, "metadata": {}, "outputs": [],
        "source": format!("{}sys.path.insert(0, str(root))\n", unpack(files)),
    });
    if book["nbformat_minor"].as_u64() >= Some(5) {
        cell["id"] = json!("yantra-files");
    }
    let cells = book["cells"].as_array_mut().ok_or("This notebook has no cells to run.")?;
    cells.insert(0, cell);
    Ok(book.to_string())
}

#[tauri::command(async)]
pub fn open_kaggle(path: String) -> Res<()> {
    let url = format!("https://www.kaggle.com/{}", path.trim_start_matches('/'));
    let status = Command::new("xdg-open").arg(url).status().map_err(err)?;
    status.success().then_some(()).ok_or("Couldn't open the browser.".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bundle_runs_a_multi_file_project() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::create_dir_all(root.join("nets")).unwrap();
        fs::create_dir_all(root.join(".venv")).unwrap();
        fs::write(root.join(".venv/junk.py"), "").unwrap();
        fs::write(root.join("nets/mlp.py"), "NAME = 'é \"q\" \\\\ \\n end'\n").unwrap();
        fs::write(
            root.join("train.py"),
            "from nets.mlp import NAME\nif __name__ == '__main__':\n    print(ascii(NAME))\n",
        )
        .unwrap();
        let files = python_files(root);
        assert_eq!(files.keys().collect::<Vec<_>>(), ["nets/mlp.py", "train.py"]);
        let target = root.join("unpacked");
        let script = bundle(&files, "train.py")
            .replace("/tmp/yantra-project", target.to_str().unwrap());
        assert_eq!(python(&script), r#"'\xe9 "q" \\ \n end'"#);
    }

    fn python(code: &str) -> String {
        let out = Command::new("python3").args(["-c", code]).output().unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).trim().into()
    }

    #[test]
    fn notebooks_carry_the_package() {
        let dir = tempfile::tempdir().unwrap();
        let book = r#"{"cells":[{"cell_type":"code","source":["import yantra\n","yantra.log(loss=0.5, step=3)"]}],"nbformat":4,"nbformat_minor":5}"#;
        assert!(uses_package(book));
        let files = BTreeMap::from([("yantra.py".to_string(), PACKAGE.to_string())]);
        let sent: Value = serde_json::from_str(&with_files(book, &files).unwrap()).unwrap();
        let first = sent["cells"][0]["source"].as_str().unwrap();
        let first = first.replace("/tmp/yantra-project", dir.path().to_str().unwrap());
        let second = "import yantra\nyantra.log(loss=0.5, step=3)";
        assert_eq!(python(&format!("{first}{second}")), "[yantra] step=3 loss=0.5");
    }

    #[test]
    fn push_output_is_the_result() {
        let ok = "The following are not valid dataset sources and could not be added to the kernel: ['a/b']\n\
                  Kernel version 3 successfully pushed.  Please check progress at https://www.kaggle.com/code/me/my-net\n";
        let pushed = parse_push(ok).unwrap();
        assert_eq!(pushed.kernel, "me/my-net/3");
        assert!(pushed.note.unwrap().contains("a/b"));
        assert!(parse_push("Kernel push error: Maximum batch GPU session count reached").is_err());
    }
}
