//! Config directory, project root and the small text files the gateway keeps there.

use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

pub const GATEWAY_PORT: u16 = 8788;
pub const BEEPER_PORT: u16 = 23373;
pub const LOG_LINES: usize = 400;

pub struct Config {
    /// `%APPDATA%\filen-mcp`
    pub dir: PathBuf,
    /// Directory that holds `dist\online.js`.
    pub root: PathBuf,
}

impl Config {
    pub fn load() -> Self {
        let appdata = std::env::var_os("APPDATA").expect("APPDATA is not set");
        let exe_dir = std::env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(Path::to_path_buf))
            .unwrap_or_default();
        let root = std::env::var_os("GATEWAY_ROOT")
            .map(PathBuf::from)
            .or_else(|| find_root(&exe_dir))
            .unwrap_or(exe_dir);
        Self { dir: Path::new(&appdata).join("filen-mcp"), root }
    }

    pub fn log_file(&self) -> PathBuf {
        self.dir.join("gateway.log")
    }

    pub fn online_js(&self) -> PathBuf {
        self.root.join("dist").join("online.js")
    }

    /// Trimmed file contents, or "" when the file cannot be read.
    pub fn read(&self, name: &str) -> String {
        std::fs::read_to_string(self.dir.join(name)).map(|s| trim_cfg(&s).to_owned()).unwrap_or_default()
    }

    /// `https://<domain>/<secret>/mcp`, or `None` while the domain or secret is missing.
    pub fn base_url(&self) -> Option<String> {
        base_url(&self.read("ngrok-domain.txt"), &self.read("online-secret.txt"))
    }
}

/// First directory (starting at `start`, going up) that contains `dist\online.js`.
pub fn find_root(start: &Path) -> Option<PathBuf> {
    start.ancestors().find(|d| d.join("dist").join("online.js").is_file()).map(Path::to_path_buf)
}

fn trim_cfg(s: &str) -> &str {
    s.trim_start_matches('\u{feff}').trim_matches([' ', '\t', '\r', '\n'])
}

pub fn base_url(domain: &str, secret: &str) -> Option<String> {
    let domain = strip_scheme(domain);
    if domain.is_empty() || secret.is_empty() {
        return None;
    }
    Some(format!("https://{domain}/{secret}/mcp"))
}

fn strip_scheme(domain: &str) -> &str {
    for scheme in ["https://", "http://"] {
        if domain.len() >= scheme.len() && domain[..scheme.len()].eq_ignore_ascii_case(scheme) {
            return &domain[scheme.len()..];
        }
    }
    domain
}

/// Last `n` lines of the file, joined with `\n`. Reads only the tail of the file.
pub fn tail_lines(path: &Path, n: usize) -> io::Result<String> {
    let mut file = File::open(path)?;
    let mut pos = file.metadata()?.len();
    let mut buf: Vec<u8> = Vec::new();
    // n + 1 newlines guarantee n complete lines even when the first piece is cut mid-line.
    while pos > 0 && buf.iter().filter(|&&b| b == b'\n').count() <= n {
        let chunk = pos.min(64 * 1024);
        pos -= chunk;
        file.seek(SeekFrom::Start(pos))?;
        let mut block = vec![0; chunk as usize];
        file.read_exact(&mut block)?;
        block.extend_from_slice(&buf);
        buf = block;
    }
    let text = String::from_utf8_lossy(&buf);
    let text = text.strip_suffix('\n').unwrap_or(&text);
    let lines: Vec<&str> = text.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).collect();
    Ok(lines[lines.len().saturating_sub(n)..].join("\n"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(name: &str, content: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!("gateway-gui-test-{}-{name}", std::process::id()));
        std::fs::write(&p, content).unwrap();
        p
    }

    #[test]
    fn base_url_strips_scheme_and_requires_both() {
        assert_eq!(base_url("HTTPS://a.ngrok.app", "s3").as_deref(), Some("https://a.ngrok.app/s3/mcp"));
        assert_eq!(base_url("a.ngrok.app", "s3").as_deref(), Some("https://a.ngrok.app/s3/mcp"));
        assert_eq!(base_url("http://a.b", "x").as_deref(), Some("https://a.b/x/mcp"));
        assert_eq!(base_url("", "s3"), None);
        assert_eq!(base_url("a.b", ""), None);
        assert_eq!(base_url("https://", "s"), None);
    }

    #[test]
    fn trim_cfg_removes_whitespace_and_bom() {
        assert_eq!(trim_cfg("\u{feff} \tabc\r\n"), "abc");
        assert_eq!(trim_cfg("\r\n"), "");
    }

    #[test]
    fn tail_returns_last_lines_without_cr() {
        let p = temp("tail", "one\r\ntwo\r\nthree\r\nfour\r\n");
        assert_eq!(tail_lines(&p, 2).unwrap(), "three\nfour");
        assert_eq!(tail_lines(&p, 10).unwrap(), "one\ntwo\nthree\nfour");
        std::fs::remove_file(p).unwrap();
    }

    #[test]
    fn tail_handles_no_trailing_newline_and_empty() {
        let p = temp("tail2", "a\nb");
        assert_eq!(tail_lines(&p, 1).unwrap(), "b");
        std::fs::write(&p, "").unwrap();
        assert_eq!(tail_lines(&p, 5).unwrap(), "");
        std::fs::remove_file(p).unwrap();
    }

    #[test]
    fn tail_spans_multiple_read_blocks() {
        let body: String = (0..30_000).map(|i| format!("line {i}\n")).collect();
        let p = temp("tail3", &body);
        let out = tail_lines(&p, 400).unwrap();
        let lines: Vec<&str> = out.split('\n').collect();
        assert_eq!(lines.len(), 400);
        assert_eq!(lines[0], "line 29600");
        assert_eq!(lines[399], "line 29999");
        std::fs::remove_file(p).unwrap();
    }

    #[test]
    fn tail_missing_file_is_error() {
        assert!(tail_lines(Path::new("Z:\\definitely\\missing.log"), 5).is_err());
    }
}
