//! The egui window: status rows, controls, log panel, and the background poller feeding them.

use crate::config::{Config, LOG_LINES};
use crate::{procs, win};
use eframe::egui::{
    self, vec2, Button, Color32, CursorIcon, FontData, FontDefinitions, FontFamily, FontId, Frame, Label, Margin,
    RichText, ScrollArea, Sense, Stroke, TextStyle, TextWrapMode,
};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const BG: Color32 = Color32::from_rgb(0x1E, 0x1E, 0x1E);
const PANEL: Color32 = Color32::from_rgb(0x2B, 0x2B, 0x2B);
const TEXT: Color32 = Color32::from_rgb(0xE6, 0xE6, 0xE6);
const OK: Color32 = Color32::from_rgb(0x3F, 0xB9, 0x50);
const BAD: Color32 = Color32::from_rgb(0xF8, 0x51, 0x49);
const WARN: Color32 = Color32::from_rgb(0xD2, 0x99, 0x22);

const WIDTH: f32 = 800.0;
const MARGIN_X: i8 = 14;
const MARGIN_Y: i8 = 12;
const LOG_ROWS: f32 = 20.0;
const POLL: Duration = Duration::from_secs(2);
const TOAST: Duration = Duration::from_millis(1500);

pub fn initial_size() -> [f32; 2] {
    [WIDTH, 500.0]
}

/// What the poller last observed; the UI only ever renders this.
#[derive(Clone, Default, PartialEq)]
struct Snapshot {
    gateway: bool,
    ngrok: bool,
    beeper: bool,
    beeper_cfg: bool,
    gemini_cfg: bool,
    log: Arc<str>,
}

struct Shared {
    snapshot: Mutex<Snapshot>,
    log_open: AtomicBool,
}

pub struct App {
    cfg: Arc<Config>,
    shared: Arc<Shared>,
    poke: Sender<()>,
    allow_writes: bool,
    log_open: bool,
    /// Bumped whenever the log is reopened so the scroll area starts at the bottom again.
    log_epoch: u32,
    toast: Option<(String, Instant)>,
    last_height_request: Option<i32>,
    dark_title: bool,
}

impl App {
    pub fn new(cc: &eframe::CreationContext<'_>, cfg: Arc<Config>) -> Self {
        configure_style(&cc.egui_ctx);
        let shared = Arc::new(Shared { snapshot: Mutex::default(), log_open: AtomicBool::new(true) });
        let (poke, wake) = mpsc::channel();
        let (c, s, ctx) = (cfg.clone(), shared.clone(), cc.egui_ctx.clone());
        std::thread::spawn(move || poll_loop(&c, &s, &wake, &ctx));
        Self {
            cfg,
            shared,
            poke,
            allow_writes: true,
            log_open: true,
            log_epoch: 0,
            toast: None,
            last_height_request: None,
            dark_title: false,
        }
    }

    fn start(&self) {
        let (cfg, poke, read_only) = (self.cfg.clone(), self.poke.clone(), !self.allow_writes);
        std::thread::spawn(move || {
            if let Err(msg) = procs::start_gateway(&cfg, read_only) {
                win::message_box(&msg);
                return;
            }
            std::thread::sleep(Duration::from_millis(1500));
            let _ = poke.send(());
        });
    }

    fn stop(&self) {
        let poke = self.poke.clone();
        std::thread::spawn(move || {
            procs::kill_all();
            let _ = poke.send(());
        });
    }

    fn copy_url(&mut self, ctx: &egui::Context, which: &str) {
        let Some(base) = self.cfg.base_url() else {
            let msg = format!("Missing ngrok-domain.txt or online-secret.txt in {}", self.cfg.dir.display());
            std::thread::spawn(move || win::message_box(&msg));
            return;
        };
        ctx.copy_text(format!("{base}/{which}"));
        self.toast = Some((format!("Copied {which} URL"), Instant::now()));
        ctx.request_repaint_after(TOAST);
    }

    fn toggle_log(&mut self) {
        self.log_open = !self.log_open;
        self.shared.log_open.store(self.log_open, Ordering::Relaxed);
        if self.log_open {
            self.log_epoch += 1;
            let _ = self.poke.send(());
        }
    }

    fn controls(&mut self, ui: &mut egui::Ui, snap: &Snapshot) {
        ui.add_space(6.0);
        ui.add_enabled(
            !snap.gateway,
            egui::Checkbox::new(
                &mut self.allow_writes,
                "Allow Filen writes (create / move / copy / trash; never permanent delete)",
            ),
        );
        ui.add_space(2.0);
        ui.horizontal(|ui| {
            ui.spacing_mut().item_spacing.x = 8.0;
            if button(ui, "Start", 96.0, !snap.gateway) {
                self.start();
            }
            if button(ui, "Stop", 96.0, snap.gateway || snap.ngrok) {
                self.stop();
            }
            ui.add_space(12.0);
            if button(ui, "Copy Filen URL", 124.0, true) {
                self.copy_url(ui.ctx(), "filen");
            }
            if button(ui, "Copy Beeper URL", 124.0, snap.beeper_cfg) {
                self.copy_url(ui.ctx(), "beeper");
            }
            if button(ui, "Copy Gemini URL", 124.0, snap.gemini_cfg) {
                self.copy_url(ui.ctx(), "gemini");
            }
            ui.add_space(12.0);
            if button(ui, "Hide to tray", 112.0, true) {
                win::hide_main();
            }
        });
    }

    fn log_panel(&mut self, ui: &mut egui::Ui, snap: &Snapshot) {
        ui.add_space(6.0);
        ui.horizontal(|ui| {
            let arrow = if self.log_open { "▼" } else { "▶" };
            let header = ui.add(Label::new(format!("{arrow}  Log")).sense(Sense::click()));
            if header.on_hover_cursor(CursorIcon::PointingHand).clicked() {
                self.toggle_log();
            }
            if let Some((msg, _)) = &self.toast {
                ui.label(RichText::new(msg).color(OK));
            }
        });
        if !self.log_open {
            return;
        }
        let rows_height = ui.text_style_height(&TextStyle::Monospace) * LOG_ROWS;
        Frame::new().fill(PANEL).stroke(Stroke::new(1.0_f32, Color32::from_gray(0x45))).inner_margin(Margin::same(4)).show(
            ui,
            |ui| {
                ui.set_min_width(ui.available_width());
                ScrollArea::both()
                    .id_salt(self.log_epoch)
                    .stick_to_bottom(true)
                    .auto_shrink([false, false])
                    .min_scrolled_height(rows_height)
                    .max_height(rows_height)
                    .show(ui, |ui| {
                        ui.add(Label::new(RichText::new(&*snap.log).monospace()).wrap_mode(TextWrapMode::Extend));
                    });
            },
        );
    }

    /// Keeps the window exactly as tall as its content (log panel open or closed).
    fn fit_window(&mut self, ctx: &egui::Context, content_height: f32) {
        let want = content_height + 2.0 * f32::from(MARGIN_Y);
        let rounded = want.round() as i32;
        if (want - ctx.screen_rect().height()).abs() > 1.0 && self.last_height_request != Some(rounded) {
            self.last_height_request = Some(rounded);
            ctx.send_viewport_cmd(egui::ViewportCommand::InnerSize(vec2(WIDTH, want)));
        }
    }
}

impl eframe::App for App {
    fn update(&mut self, ctx: &egui::Context, _frame: &mut eframe::Frame) {
        if !self.dark_title {
            self.dark_title = win::dark_title_bar();
        }
        if ctx.input(|i| i.viewport().close_requested()) {
            win::hide_main();
            procs::kill_all();
        }
        if self.toast.as_ref().is_some_and(|(_, t)| t.elapsed() >= TOAST) {
            self.toast = None;
        }
        let snap = self.shared.snapshot.lock().unwrap().clone();
        let mut content_height = 0.0;
        egui::CentralPanel::default()
            .frame(Frame::new().fill(BG).inner_margin(Margin::symmetric(MARGIN_X, MARGIN_Y)))
            .show(ctx, |ui| {
                status_rows(ui, &snap);
                self.controls(ui, &snap);
                self.log_panel(ui, &snap);
                content_height = ui.min_rect().height();
            });
        self.fit_window(ctx, content_height);
    }
}

fn button(ui: &mut egui::Ui, label: &str, width: f32, enabled: bool) -> bool {
    ui.add_enabled(enabled, Button::new(label).min_size(vec2(width, 28.0))).clicked()
}

fn status_rows(ui: &mut egui::Ui, snap: &Snapshot) {
    let rows = [
        ("Gateway", snap.gateway, "Running", "Stopped", BAD),
        ("ngrok tunnel", snap.ngrok, "Up", "Down", BAD),
        ("Beeper Desktop", snap.beeper, "Reachable", "Not running (Beeper route will fail)", WARN),
    ];
    egui::Grid::new("status").num_columns(2).min_col_width(120.0).spacing([10.0, 6.0]).show(ui, |ui| {
        for (name, up, yes, no, no_color) in rows {
            ui.label(name);
            ui.label(RichText::new(if up { yes } else { no }).color(if up { OK } else { no_color }));
            ui.end_row();
        }
    });
}

fn configure_style(ctx: &egui::Context) {
    let mut visuals = egui::Visuals::dark();
    visuals.override_text_color = Some(TEXT);
    visuals.panel_fill = BG;
    visuals.window_fill = BG;
    visuals.extreme_bg_color = PANEL;
    ctx.set_visuals(visuals);
    ctx.style_mut(|s| {
        s.text_styles.insert(TextStyle::Body, FontId::new(14.0, FontFamily::Proportional));
        s.text_styles.insert(TextStyle::Button, FontId::new(14.0, FontFamily::Proportional));
        s.text_styles.insert(TextStyle::Monospace, FontId::new(13.0, FontFamily::Monospace));
    });
    ctx.set_fonts(system_fonts());
}

/// Segoe UI and Consolas from the Windows font folder, ahead of egui's bundled fonts.
fn system_fonts() -> FontDefinitions {
    let mut fonts = FontDefinitions::default();
    let dir = std::path::Path::new(&std::env::var_os("WINDIR").unwrap_or_else(|| "C:\\Windows".into())).join("Fonts");
    for (name, file, family) in [
        ("segoeui", "segoeui.ttf", FontFamily::Proportional),
        ("consolas", "consola.ttf", FontFamily::Monospace),
    ] {
        if let Ok(bytes) = std::fs::read(dir.join(file)) {
            fonts.font_data.insert(name.into(), Arc::new(FontData::from_owned(bytes)));
            fonts.families.entry(family).or_default().insert(0, name.into());
        }
    }
    fonts
}

fn poll_loop(cfg: &Config, shared: &Shared, wake: &mpsc::Receiver<()>, ctx: &egui::Context) {
    let mut scanner = procs::Scanner::new();
    loop {
        let found = scanner.scan();
        let mut next = Snapshot {
            gateway: !found.gateway.is_empty(),
            ngrok: !found.ngrok.is_empty(),
            beeper: procs::beeper_reachable(),
            beeper_cfg: !cfg.read("beeper-token.txt").is_empty(),
            gemini_cfg: !cfg.read("gemini-key.txt").is_empty(),
            log: shared.snapshot.lock().unwrap().log.clone(),
        };
        if shared.log_open.load(Ordering::Relaxed) {
            if let Ok(text) = crate::config::tail_lines(&cfg.log_file(), LOG_LINES) {
                if *text != *next.log {
                    next.log = text.into();
                }
            }
        }
        let mut current = shared.snapshot.lock().unwrap();
        if *current != next {
            *current = next;
            ctx.request_repaint();
        }
        drop(current);
        if wake.recv_timeout(POLL) == Err(RecvTimeoutError::Disconnected) {
            return;
        }
    }
}
