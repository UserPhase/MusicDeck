use std::{
    cell::{Cell, RefCell},
    rc::Rc,
};

use tauri::{AppHandle, Manager, WebviewWindow};
use windows::{
    core::{w, Error, Result},
    Win32::{
        Foundation::{HWND, LPARAM, LRESULT, WPARAM},
        System::Com::{CoCreateInstance, CLSCTX_INPROC_SERVER},
        UI::{
            Shell::{
                DefSubclassProc, GetWindowSubclass, ITaskbarList3, RemoveWindowSubclass,
                SetWindowSubclass, TaskbarList, THBF_ENABLED, THBN_CLICKED, THB_FLAGS, THB_ICON,
                THB_TOOLTIP, THUMBBUTTON,
            },
            WindowsAndMessaging::{
                CreateIconFromResourceEx, DestroyIcon, RegisterWindowMessageW, HICON, IMAGE_FLAGS,
                WM_COMMAND, WM_NCDESTROY,
            },
        },
    },
};

use crate::emit_media_control;

const SUBCLASS_ID: usize = 0x4d445442;
const PREVIOUS: u32 = 1;
const PLAY_PAUSE: u32 = 2;
const NEXT: u32 = 3;

#[repr(align(4))]
struct IconResource<const N: usize>([u8; N]);

const PREVIOUS_ICON: &[u8] = &IconResource(*include_bytes!("../icons/taskbar/previous.png")).0;
const PLAY_ICON: &[u8] = &IconResource(*include_bytes!("../icons/taskbar/play.png")).0;
const PAUSE_ICON: &[u8] = &IconResource(*include_bytes!("../icons/taskbar/pause.png")).0;
const NEXT_ICON: &[u8] = &IconResource(*include_bytes!("../icons/taskbar/next.png")).0;

struct Icon(HICON);

impl Icon {
    fn new(resource: &[u8]) -> Result<Self> {
        // Windows accepts PNG resources and requires them to be DWORD-aligned.
        unsafe { CreateIconFromResourceEx(resource, true, 0x0003_0000, 16, 16, IMAGE_FLAGS(0)) }
            .map(Self)
    }
}

impl Drop for Icon {
    fn drop(&mut self) {
        unsafe {
            let _ = DestroyIcon(self.0);
        }
    }
}

struct Toolbar {
    app: AppHandle,
    taskbar_created: u32,
    taskbar: RefCell<Option<ITaskbarList3>>,
    playing: Cell<bool>,
    previous: Icon,
    play: Icon,
    pause: Icon,
    next: Icon,
}

impl Toolbar {
    fn play_pause(&self) -> THUMBBUTTON {
        if self.playing.get() {
            button(PLAY_PAUSE, &self.pause, "Pause")
        } else {
            button(PLAY_PAUSE, &self.play, "Play")
        }
    }

    fn install_buttons(&self, hwnd: HWND) -> Result<()> {
        let taskbar: ITaskbarList3 =
            unsafe { CoCreateInstance(&TaskbarList, None, CLSCTX_INPROC_SERVER)? };
        let buttons = [
            button(PREVIOUS, &self.previous, "Previous track"),
            self.play_pause(),
            button(NEXT, &self.next, "Next track"),
        ];
        unsafe {
            taskbar.HrInit()?;
            if taskbar.ThumbBarAddButtons(hwnd, &buttons).is_err() {
                // A repeated shell notification can refer to an existing toolbar.
                taskbar.ThumbBarUpdateButtons(hwnd, &buttons)?;
            }
        }
        self.taskbar.replace(Some(taskbar));
        Ok(())
    }
}

fn button(id: u32, icon: &Icon, tooltip: &str) -> THUMBBUTTON {
    let mut button = THUMBBUTTON {
        dwMask: THB_FLAGS | THB_ICON | THB_TOOLTIP,
        iId: id,
        hIcon: icon.0,
        dwFlags: THBF_ENABLED,
        ..Default::default()
    };
    for (unit, character) in button.szTip[..259].iter_mut().zip(tooltip.encode_utf16()) {
        *unit = character;
    }
    button
}

fn media_action(id: u32) -> Option<&'static str> {
    match id {
        PREVIOUS => Some("previous"),
        PLAY_PAUSE => Some("toggle-play"),
        NEXT => Some("next"),
        _ => None,
    }
}

// The subclass owns one Rc reference until WM_NCDESTROY. All access is on the
// window thread, and calls into the shell keep a reference across reentry.
unsafe fn retain_toolbar(reference: usize) -> Rc<Toolbar> {
    let pointer = reference as *const Toolbar;
    Rc::increment_strong_count(pointer);
    Rc::from_raw(pointer)
}

unsafe extern "system" fn window_proc(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    subclass_id: usize,
    reference: usize,
) -> LRESULT {
    if message == WM_NCDESTROY {
        let _ = RemoveWindowSubclass(hwnd, Some(window_proc), subclass_id);
        drop(Rc::from_raw(reference as *const Toolbar));
    } else {
        let toolbar = retain_toolbar(reference);
        if message == toolbar.taskbar_created {
            if let Err(error) = toolbar.install_buttons(hwnd) {
                eprintln!("Could not add Windows taskbar buttons: {error}");
            }
        } else if message == WM_COMMAND && ((wparam.0 >> 16) & 0xffff) as u32 == THBN_CLICKED {
            if let Some(action) = media_action((wparam.0 & 0xffff) as u32) {
                emit_media_control(&toolbar.app, action);
                return LRESULT(0);
            }
        }
    }
    DefSubclassProc(hwnd, message, wparam, lparam)
}

pub fn attach(window: &WebviewWindow) -> std::result::Result<(), Box<dyn std::error::Error>> {
    let hwnd = window.hwnd()?;
    if unsafe { GetWindowSubclass(hwnd, Some(window_proc), SUBCLASS_ID, None).as_bool() } {
        return Ok(());
    }
    let taskbar_created = unsafe { RegisterWindowMessageW(w!("TaskbarButtonCreated")) };
    if taskbar_created == 0 {
        return Err(Error::from_thread().into());
    }
    let toolbar = Rc::new(Toolbar {
        app: window.app_handle().clone(),
        taskbar_created,
        taskbar: RefCell::new(None),
        playing: Cell::new(false),
        previous: Icon::new(PREVIOUS_ICON)?,
        play: Icon::new(PLAY_ICON)?,
        pause: Icon::new(PAUSE_ICON)?,
        next: Icon::new(NEXT_ICON)?,
    });
    let reference = Rc::into_raw(toolbar);
    if unsafe {
        !SetWindowSubclass(hwnd, Some(window_proc), SUBCLASS_ID, reference as usize).as_bool()
    } {
        unsafe {
            drop(Rc::from_raw(reference));
        }
        return Err(Error::from_thread().into());
    }
    Ok(())
}

pub fn update_playback(window: &WebviewWindow, playing: bool) {
    let main_window = window.clone();
    let _ = window.run_on_main_thread(move || {
        let Ok(hwnd) = main_window.hwnd() else { return };
        let mut reference = 0;
        if unsafe {
            !GetWindowSubclass(hwnd, Some(window_proc), SUBCLASS_ID, Some(&mut reference)).as_bool()
        } {
            return;
        }
        let toolbar = unsafe { retain_toolbar(reference) };
        if toolbar.playing.replace(playing) == playing {
            return;
        }
        let taskbar = toolbar.taskbar.borrow().clone();
        if let Some(taskbar) = taskbar {
            if let Err(error) =
                unsafe { taskbar.ThumbBarUpdateButtons(hwnd, &[toolbar.play_pause()]) }
            {
                eprintln!("Could not update Windows taskbar buttons: {error}");
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loads_native_glyphs_and_uses_the_existing_media_actions() {
        for resource in [PREVIOUS_ICON, PLAY_ICON, PAUSE_ICON, NEXT_ICON] {
            Icon::new(resource).expect("Windows should load the embedded 16px icon");
        }
        assert_eq!(
            [PREVIOUS, PLAY_PAUSE, NEXT].map(media_action),
            [Some("previous"), Some("toggle-play"), Some("next"),]
        );
        assert_eq!(media_action(0), None);
    }
}
