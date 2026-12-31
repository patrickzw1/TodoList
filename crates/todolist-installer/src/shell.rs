//! Send document paths and item IDs to Windows without a command line.
use crate::native::wide;
use std::{path::Path, ptr};
use windows_sys::Win32::{
    Foundation::RPC_E_CHANGED_MODE,
    System::Com::{CoInitializeEx, CoTaskMemFree, CoUninitialize, COINIT_APARTMENTTHREADED},
    UI::{
        Shell::{SHOpenFolderAndSelectItems, SHParseDisplayName, ShellExecuteW},
        WindowsAndMessaging::SW_SHOWNORMAL,
    },
};

fn with_com(action: impl FnOnce() -> Result<(), String>) -> Result<(), String> {
    let status = unsafe { CoInitializeEx(ptr::null(), COINIT_APARTMENTTHREADED as u32) };
    if status < 0 && status != RPC_E_CHANGED_MODE {
        return Err("无法初始化 Windows 文件服务。".into());
    }
    let result = action();
    if status >= 0 {
        unsafe { CoUninitialize() };
    }
    result
}

pub fn open(path: &Path) -> Result<(), String> {
    let file = wide(path.as_os_str());
    with_com(|| {
        let code = unsafe {
            ShellExecuteW(
                ptr::null_mut(),
                windows_sys::w!("open"),
                file.as_ptr(),
                ptr::null(),
                ptr::null(),
                SW_SHOWNORMAL,
            )
        } as isize;
        if code <= 32 {
            return Err("无法使用默认应用打开，请检查文件关联。".into());
        }
        Ok(())
    })
}

pub fn reveal(path: &Path) -> Result<(), String> {
    let file = wide(path.as_os_str());
    with_com(|| {
        let mut item = ptr::null_mut();
        let result = unsafe {
            SHParseDisplayName(
                file.as_ptr(),
                ptr::null_mut(),
                &mut item,
                0,
                ptr::null_mut(),
            )
        };
        if result < 0 || item.is_null() {
            return Err("无法定位文件。".into());
        }
        // With cidl == 0, Windows selects the absolute item in its parent.
        let result = unsafe { SHOpenFolderAndSelectItems(item, 0, ptr::null(), 0) };
        unsafe {
            CoTaskMemFree(item.cast());
        }
        if result < 0 {
            return Err("无法在文件夹中显示文件。".into());
        }
        Ok(())
    })
}
