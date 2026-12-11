//! Process discovery, start/stop of the gateway, and the Beeper reachability probe.

use crate::config::{Config, BEEPER_PORT, GATEWAY_PORT};
use regex::Regex;
use std::fs::File;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::os::windows::process::CommandExt;
use std::process::{Command, Stdio};
use std::sync::LazyLock;
use std::time::Duration;
use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;

static GATEWAY_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)dist[\\/]online\.js").unwrap());
static NGROK_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!(r"\s{GATEWAY_PORT}(\s|$)")).unwrap());

#[derive(Default)]
pub struct Found {
    pub gateway: Vec<u32>,
    pub ngrok: Vec<u32>,
}

pub struct Scanner(System);

impl Scanner {
    pub fn new() -> Self {
        Self(System::new().expect("process enumeration is not supported"))
    }

    pub fn scan(&mut self) -> Found {
        self.0.refresh_processes_specifics(
            ProcessesToUpdate::All,
            true,
            ProcessRefreshKind::nothing().with_cmd(UpdateKind::Always),
        );
        let mut found = Found::default();
        for (pid, p) in self.0.processes() {
            let name = p.name().to_string_lossy();
            let gateway = name.eq_ignore_ascii_case("node.exe") || name.eq_ignore_ascii_case("vp.exe");
            let ngrok = name.eq_ignore_ascii_case("ngrok.exe");
            if !gateway && !ngrok {
                continue;
            }
            let cmd = p.cmd().iter().map(|a| a.to_string_lossy()).collect::<Vec<_>>().join(" ");
            if gateway && matches_gateway(&cmd) {
                found.gateway.push(pid.as_u32());
            } else if ngrok && matches_ngrok(&cmd) {
                found.ngrok.push(pid.as_u32());
            }
        }
        found
    }
}

fn matches_gateway(cmd: &str) -> bool {
    GATEWAY_RE.is_match(cmd)
}

fn matches_ngrok(cmd: &str) -> bool {
    NGROK_RE.is_match(cmd)
}

/// Any HTTP answer (even 401/404) means Beeper Desktop is listening.
pub fn beeper_reachable() -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], BEEPER_PORT));
    let Ok(mut s) = TcpStream::connect_timeout(&addr, Duration::from_millis(300)) else {
        return false;
    };
    let t = Some(Duration::from_millis(500));
    let _ = (s.set_read_timeout(t), s.set_write_timeout(t));
    let req = format!("GET / HTTP/1.1\r\nHost: 127.0.0.1:{BEEPER_PORT}\r\nConnection: close\r\n\r\n");
    s.write_all(req.as_bytes()).is_ok() && s.read(&mut [0u8; 1]).is_ok_and(|n| n > 0)
}

/// Starts `node dist/online.js` hidden, with output truncated into `gateway.log`.
pub fn start_gateway(cfg: &Config, read_only: bool) -> Result<(), String> {
    if !Scanner::new().scan().gateway.is_empty() {
        return Ok(());
    }
    if !cfg.online_js().is_file() {
        return Err(format!("dist\\online.js not found. Run \"npm run build\" in {}", cfg.root.display()));
    }
    std::fs::create_dir_all(&cfg.dir).map_err(|e| e.to_string())?;
    let log = File::create(cfg.log_file()).map_err(|e| e.to_string())?;
    let err = log.try_clone().map_err(|e| e.to_string())?;
    let mut cmd = Command::new("node");
    cmd.arg("dist/online.js").current_dir(&cfg.root);
    if read_only {
        cmd.arg("--read-only");
    }
    cmd.stdin(Stdio::null())
        .stdout(log)
        .stderr(err)
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map(drop)
        .map_err(|e| format!("Could not start node: {e}"))
}

fn taskkill(pid: u32) {
    let _ = Command::new("taskkill")
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .status();
}

/// `/T` takes ngrok down with its parent node; the second scan catches a stray ngrok.
pub fn kill_all() {
    let mut scanner = Scanner::new();
    scanner.scan().gateway.into_iter().for_each(taskkill);
    scanner.scan().ngrok.into_iter().for_each(taskkill);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gateway_cmdline_matches_either_slash_any_case() {
        assert!(matches_gateway("node dist/online.js --read-only"));
        assert!(matches_gateway(r"C:\x\node.exe C:\proj\DIST\Online.JS"));
        assert!(!matches_gateway("node dist/offline.js"));
        assert!(!matches_gateway("node server.js"));
    }

    #[test]
    fn ngrok_cmdline_needs_whole_port_token() {
        assert!(matches_ngrok("ngrok http 8788"));
        assert!(matches_ngrok("ngrok http 8788 --domain=a.b"));
        assert!(!matches_ngrok("ngrok http 87881"));
        assert!(!matches_ngrok("ngrok http 18788"));
        assert!(!matches_ngrok("ngrok http --addr=8788"));
    }
}
