use crate::{Res, err, python_tool};
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, Stdio};
use std::sync::Mutex;
use tauri::State;
use tauri::ipc::{Channel, InvokeResponseBody};

#[derive(Default)]
pub struct Lsp(Mutex<Option<Child>>);

fn read_message(r: &mut impl BufRead) -> Option<String> {
    let mut len = 0;
    loop {
        let mut line = String::new();
        if r.read_line(&mut line).ok()? == 0 {
            return None;
        }
        let line = line.trim();
        if line.is_empty() {
            break;
        }
        if let Some((name, value)) = line.split_once(':') {
            if name.eq_ignore_ascii_case("content-length") {
                len = value.trim().parse().ok()?;
            }
        }
    }
    let mut body = vec![0; len];
    r.read_exact(&mut body).ok()?;
    String::from_utf8(body).ok()
}

/// Starts the `ty` Python language server for a project, replacing the previous one.
#[tauri::command(async)]
pub fn lsp_start(lsp: State<Lsp>, root: PathBuf, out: Channel<InvokeResponseBody>) -> Res<()> {
    let mut child = python_tool("ty")?
        .arg("server")
        .current_dir(root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(err)?;
    let mut stdout = BufReader::new(child.stdout.take().unwrap());
    if let Some(mut old) = lsp.0.lock().unwrap().replace(child) {
        let _ = old.kill();
        let _ = old.wait();
    }
    std::thread::spawn(move || {
        while let Some(m) = read_message(&mut stdout) {
            if out.send(InvokeResponseBody::Json(m)).is_err() {
                break;
            }
        }
    });
    Ok(())
}

// The editor waits for each send before the next, which keeps messages in order.
#[tauri::command(async)]
pub fn lsp_send(lsp: State<Lsp>, message: String) -> Res<()> {
    let mut guard = lsp.0.lock().unwrap();
    let Some(stdin) = guard.as_mut().and_then(|c| c.stdin.as_mut()) else { return Ok(()) };
    write!(stdin, "Content-Length: {}\r\n\r\n{message}", message.len())
        .and_then(|_| stdin.flush())
        .map_err(err)
}

#[cfg(test)]
mod tests {
    #[test]
    fn reads_framed_messages() {
        let raw = "Content-Length: 4\r\nContent-Type: x\r\n\r\n\"é\"content-length: 2\r\n\r\n{}";
        let mut r = raw.as_bytes();
        assert_eq!(super::read_message(&mut r).unwrap(), "\"é\"");
        assert_eq!(super::read_message(&mut r).unwrap(), "{}");
        assert_eq!(super::read_message(&mut r), None);
    }
}
