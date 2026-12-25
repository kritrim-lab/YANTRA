use crate::{Res, err};
use portable_pty::{CommandBuilder, MasterPty, PtySize, native_pty_system};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::process::Command;
use std::sync::Mutex;
use tauri::State;
use tauri::ipc::{Channel, InvokeResponseBody};

struct Pty {
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    pid: Option<u32>,
}

#[derive(Default)]
pub struct Ptys(Mutex<HashMap<String, Pty>>);

fn size(cols: u16, rows: u16) -> PtySize {
    PtySize { cols: cols.max(2), rows: rows.max(2), pixel_width: 0, pixel_height: 0 }
}

/// Runs `argv` (or the login shell when empty). `out` gets raw bytes, then the exit code as JSON.
#[tauri::command(async)]
pub fn pty_open(
    ptys: State<Ptys>,
    id: String,
    cwd: PathBuf,
    argv: Vec<String>,
    cols: u16,
    rows: u16,
    out: Channel<InvokeResponseBody>,
) -> Res<()> {
    let pair = native_pty_system().openpty(size(cols, rows)).map_err(err)?;
    let mut cmd = if argv.is_empty() {
        CommandBuilder::new_default_prog()
    } else {
        CommandBuilder::from_argv(argv.into_iter().map(Into::into).collect())
    };
    cmd.cwd(cwd);
    cmd.env("TERM", "xterm-256color");
    cmd.env("PYTHONUNBUFFERED", "1");
    let mut child = pair.slave.spawn_command(cmd).map_err(err)?;
    drop(pair.slave);
    let mut reader = pair.master.try_clone_reader().map_err(err)?;
    let writer = pair.master.take_writer().map_err(err)?;
    let pty = Pty { master: pair.master, writer, pid: child.process_id() };
    ptys.0.lock().unwrap().insert(id, pty);
    std::thread::spawn(move || {
        let mut buf = [0u8; 16384];
        while let Ok(n @ 1..) = reader.read(&mut buf) {
            if out.send(InvokeResponseBody::Raw(buf[..n].to_vec())).is_err() {
                break;
            }
        }
        let code = child.wait().map_or(1, |s| s.exit_code());
        let _ = out.send(InvokeResponseBody::Json(code.to_string()));
    });
    Ok(())
}

#[tauri::command(async)]
pub fn pty_write(ptys: State<Ptys>, id: String, data: String) -> Res<()> {
    match ptys.0.lock().unwrap().get_mut(&id) {
        Some(p) => p.writer.write_all(data.as_bytes()).map_err(err),
        None => Ok(()),
    }
}

#[tauri::command(async)]
pub fn pty_resize(ptys: State<Ptys>, id: String, cols: u16, rows: u16) -> Res<()> {
    match ptys.0.lock().unwrap().get(&id) {
        Some(p) => p.master.resize(size(cols, rows)).map_err(err),
        None => Ok(()),
    }
}

/// Forgets a session. `force` also kills it and its children, such as data loader workers.
#[tauri::command(async)]
pub fn pty_kill(ptys: State<Ptys>, id: String, force: bool) {
    let pty = ptys.0.lock().unwrap().remove(&id);
    if let (true, Some(pid)) = (force, pty.and_then(|p| p.pid)) {
        // The child leads its own session, so its pid is also its process group.
        let _ = Command::new("kill").args(["-KILL", "--", &format!("-{pid}")]).status();
    }
}
