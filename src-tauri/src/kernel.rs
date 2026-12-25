use crate::{Res, err};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::process::{ChildStdin, Command, Stdio};
use std::sync::Mutex;
use tauri::State;
use tauri::ipc::{Channel, InvokeResponseBody};

/// Closing a kernel's input tells its helper to shut the kernel down, also when Yantra dies.
#[derive(Default)]
pub struct Kernels(Mutex<HashMap<String, ChildStdin>>);

#[tauri::command(async)]
pub fn kernel_start(
    kernels: State<Kernels>,
    id: String,
    python: PathBuf,
    cwd: PathBuf,
    out: Channel<InvokeResponseBody>,
) -> Res<()> {
    let mut child = Command::new(python)
        .args(["-u", "-c", include_str!("kernel.py")])
        .current_dir(cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(err)?;
    let stdout = BufReader::new(child.stdout.take().unwrap());
    let mut stderr = child.stderr.take().unwrap();
    kernels.0.lock().unwrap().insert(id, child.stdin.take().unwrap());
    let problems = std::thread::spawn(move || {
        let mut text = Vec::new();
        let _ = stderr.read_to_end(&mut text);
        String::from_utf8_lossy(&text).into_owned()
    });
    std::thread::spawn(move || {
        for line in stdout.lines().map_while(Result::ok) {
            if out.send(InvokeResponseBody::Json(line)).is_err() {
                break;
            }
        }
        let _ = child.wait();
        let text = problems.join().unwrap_or_default();
        let ended = serde_json::json!({ "type": "ended", "text": text });
        let _ = out.send(InvokeResponseBody::Json(ended.to_string()));
    });
    Ok(())
}

#[tauri::command(async)]
pub fn kernel_send(kernels: State<Kernels>, id: String, message: serde_json::Value) -> Res<()> {
    match kernels.0.lock().unwrap().get_mut(&id) {
        Some(stdin) => writeln!(stdin, "{message}").and_then(|_| stdin.flush()).map_err(err),
        None => Err("The notebook's kernel isn't running.".into()),
    }
}

#[tauri::command(async)]
pub fn kernel_stop(kernels: State<Kernels>, id: String) {
    kernels.0.lock().unwrap().remove(&id);
}
