#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod app;
mod config;
mod icon;
mod procs;
mod tray;
mod win;

use eframe::egui;
use std::sync::Arc;

fn main() -> eframe::Result {
    if !win::claim_single_instance() {
        win::show_main();
        return Ok(());
    }
    let cfg = Arc::new(config::Config::load());
    let tray = tray::spawn();
    let viewport = egui::ViewportBuilder::default()
        .with_title(win::TITLE)
        .with_inner_size(app::initial_size())
        .with_resizable(false)
        .with_maximize_button(false)
        .with_icon(egui::IconData { rgba: icon::rgba(), width: icon::SIZE, height: icon::SIZE });
    let options = eframe::NativeOptions { viewport, ..Default::default() };
    let result = eframe::run_native(win::TITLE, options, Box::new(|cc| Ok(Box::new(app::App::new(cc, cfg)))));
    tray.stop();
    if let Err(e) = &result {
        win::message_box(&format!("Could not start the window: {e}"));
    }
    result
}
