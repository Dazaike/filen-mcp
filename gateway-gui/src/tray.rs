//! Tray icon on its own thread with its own message loop, so it works while the window is hidden.

use crate::{icon, procs, win};
use std::cell::RefCell;
use std::sync::{mpsc, Arc};
use std::thread::JoinHandle;
use tray_icon::menu::{Menu, MenuEvent, MenuItem};
use tray_icon::{Icon, MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use windows_sys::Win32::System::Threading::GetCurrentThreadId;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    DispatchMessageW, GetMessageW, PostThreadMessageW, TranslateMessage, MSG, WM_QUIT,
};

thread_local! {
    static ICON: RefCell<Option<TrayIcon>> = const { RefCell::new(None) };
}

pub struct Tray {
    thread_id: u32,
    join: JoinHandle<()>,
}

pub fn spawn() -> Tray {
    let (tx, rx) = mpsc::channel();
    let join = std::thread::spawn(move || run(tx));
    Tray { thread_id: rx.recv().expect("tray thread failed to start"), join }
}

impl Tray {
    /// Ends the message loop; the icon is removed when the thread exits.
    pub fn stop(self) {
        unsafe { PostThreadMessageW(self.thread_id, WM_QUIT, 0, 0) };
        let _ = self.join.join();
    }
}

fn run(thread_id: mpsc::Sender<u32>) {
    let show = MenuItem::new("Show", true, None);
    let exit = MenuItem::new("Exit", true, None);
    let menu = Menu::new();
    menu.append_items(&[&show, &exit]).expect("tray menu");
    let (show_id, exit_id) = (show.id().clone(), exit.id().clone());

    TrayIconEvent::set_event_handler(Some(|e| {
        if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = e {
            win::show_main();
        }
    }));
    MenuEvent::set_event_handler(Some(Arc::new(move |e: MenuEvent| {
        if e.id == show_id {
            win::show_main();
        } else if e.id == exit_id {
            win::hide_main();
            procs::kill_all();
            ICON.take();
            std::process::exit(0);
        }
    })));

    let icon = Icon::from_rgba(icon::rgba(), icon::SIZE, icon::SIZE).expect("tray icon");
    let tray = TrayIconBuilder::new()
        .with_tooltip("Filen + Beeper gateway")
        .with_icon(icon)
        .with_menu(Box::new(menu))
        .with_menu_on_left_click(false)
        .build()
        .expect("tray icon");
    ICON.set(Some(tray));
    let _ = thread_id.send(unsafe { GetCurrentThreadId() });

    let mut msg: MSG = unsafe { std::mem::zeroed() };
    while unsafe { GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) } > 0 {
        unsafe {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }
    ICON.take();
}
