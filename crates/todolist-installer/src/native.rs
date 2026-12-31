//! Narrow Windows operations for a per-user NSIS install. Never match a process by name alone.
use crate::{cache, MAIN, MCP, VERSION};
use std::{
    ffi::{OsStr, OsString},
    fs, io,
    mem::{size_of, size_of_val},
    os::windows::{
        ffi::{OsStrExt, OsStringExt},
        fs::OpenOptionsExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::{Path, PathBuf},
    ptr, thread,
    time::Duration,
};
use windows_sys::Win32::{
    Foundation::{
        ERROR_INVALID_PARAMETER, ERROR_NO_MORE_FILES, HWND, INVALID_HANDLE_VALUE, LPARAM,
        WAIT_OBJECT_0, WAIT_TIMEOUT,
    },
    Storage::FileSystem::{
        GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW, VS_FFI_SIGNATURE,
        VS_FIXEDFILEINFO,
    },
    System::{
        Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
            TH32CS_SNAPPROCESS,
        },
        Threading::{
            OpenProcess, QueryFullProcessImageNameW, TerminateProcess, WaitForSingleObject,
            PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
        },
    },
    UI::WindowsAndMessaging::{EnumWindows, GetWindowThreadProcessId, PostMessageW, WM_CLOSE},
};

pub fn wide(value: &OsStr) -> Vec<u16> {
    value.encode_wide().chain(Some(0)).collect()
}

pub fn check_version(path: &Path) -> Result<(), String> {
    if !cache::regular_file(path).map_err(|e| e.to_string())? {
        return Err("TodoList 主程序不存在。".into());
    }
    let path = wide(path.as_os_str());
    // The version API returns a pointer inside the buffer. Copy the fixed-size record
    // while the buffer is live, with an unaligned read for the Windows resource layout.
    let info = unsafe {
        let len = GetFileVersionInfoSizeW(path.as_ptr(), ptr::null_mut());
        if len == 0 || len > 16 * 1024 * 1024 {
            return Err("无法读取主程序版本。".into());
        }
        let mut data = vec![0u8; len as usize];
        let mut record = ptr::null_mut();
        let mut bytes = 0;
        if GetFileVersionInfoW(path.as_ptr(), 0, len, data.as_mut_ptr().cast()) == 0
            || VerQueryValueW(
                data.as_ptr().cast(),
                [92u16, 0].as_ptr(),
                &mut record,
                &mut bytes,
            ) == 0
            || record.is_null()
            || (bytes as usize) < size_of::<VS_FIXEDFILEINFO>()
        {
            return Err("主程序版本信息无效。".into());
        }
        record.cast::<VS_FIXEDFILEINFO>().read_unaligned()
    };
    let high = info.dwProductVersionMS;
    let low = info.dwProductVersionLS;
    let version = format!("{}.{}.{}", high >> 16, high & 65535, low >> 16);
    if info.dwSignature != VS_FFI_SIGNATURE as u32 || low & 65535 != 0 || version != VERSION {
        return Err(format!("TodoList 主程序版本校验失败，期望 {VERSION}。"));
    }
    Ok(())
}

fn process(pid: u32, access: u32) -> io::Result<OwnedHandle> {
    let handle = unsafe {
        OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE | access,
            0,
            pid,
        )
    };
    if handle.is_null() {
        return Err(io::Error::last_os_error());
    }
    // OpenProcess returned an owned, non-null process handle.
    Ok(unsafe { OwnedHandle::from_raw_handle(handle) })
}

fn image(handle: &OwnedHandle) -> io::Result<PathBuf> {
    let mut path = [0u16; 32768];
    let mut size = path.len() as u32;
    if unsafe {
        QueryFullProcessImageNameW(handle.as_raw_handle(), 0, path.as_mut_ptr(), &mut size)
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(OsString::from_wide(&path[..size as usize]).into())
}

pub fn wait_for_installer(pid: u32, expected: &Path) -> Result<(), String> {
    let handle = match process(pid, 0) {
        Err(e) if e.raw_os_error() == Some(ERROR_INVALID_PARAMETER as i32) => return Ok(()),
        Err(e) => return Err(e.to_string()),
        Ok(handle) => handle,
    };
    if unsafe { WaitForSingleObject(handle.as_raw_handle(), 0) } == WAIT_OBJECT_0 {
        return Ok(());
    }
    if !cache::path_equals(&image(&handle).map_err(|e| e.to_string())?, expected) {
        return Err("安装器进程路径不匹配。".into());
    }
    if unsafe { WaitForSingleObject(handle.as_raw_handle(), 300_000) } != WAIT_OBJECT_0 {
        return Err("等待安装器退出超时。".into());
    }
    Ok(())
}

unsafe extern "system" fn request_close(window: HWND, pid: LPARAM) -> i32 {
    let mut owner = 0;
    GetWindowThreadProcessId(window, &mut owner);
    if owner == pid as u32 {
        PostMessageW(window, WM_CLOSE, 0, 0);
    }
    1
}

fn stop_matching(pid: u32, path: &Path) -> io::Result<()> {
    // Inaccessible processes are not assumed to belong to us. The subsequent
    // exclusive-open check will fail safely if an installed file is still busy.
    let Ok(handle) = process(pid, 0) else {
        return Ok(());
    };
    if !image(&handle).is_ok_and(|actual| cache::path_equals(&actual, path)) {
        return Ok(());
    }
    if path.ends_with(MAIN) {
        unsafe {
            EnumWindows(Some(request_close), pid as LPARAM);
        }
        if unsafe { WaitForSingleObject(handle.as_raw_handle(), 750) } == WAIT_OBJECT_0 {
            return Ok(());
        }
    }
    if unsafe { WaitForSingleObject(handle.as_raw_handle(), 0) } != WAIT_TIMEOUT {
        return Ok(());
    }
    let Ok(target) = process(pid, PROCESS_TERMINATE) else {
        return Ok(());
    };
    // Recheck the final handle, keeping it open for the entire shutdown. A
    // recycled PID or another installation cannot be used as the target.
    if !cache::path_equals(&image(&target)?, path) {
        return Ok(());
    }
    if unsafe { TerminateProcess(target.as_raw_handle(), 1) } == 0
        && unsafe { WaitForSingleObject(target.as_raw_handle(), 0) } != WAIT_OBJECT_0
    {
        return Err(io::Error::last_os_error());
    }
    if unsafe { WaitForSingleObject(target.as_raw_handle(), 5000) } != WAIT_OBJECT_0 {
        return Err(io::Error::other("无法停止目标安装目录中的 TodoList。"));
    }
    Ok(())
}

pub fn stop_components(root: &Path) -> io::Result<()> {
    for name in [MAIN, MCP] {
        cache::regular_file(&root.join(name))?;
    }
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if snapshot == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    let snapshot = unsafe { OwnedHandle::from_raw_handle(snapshot) };
    let mut entry = PROCESSENTRY32W::default();
    entry.dwSize = size_of_val(&entry) as u32;
    let mut more = unsafe { Process32FirstW(snapshot.as_raw_handle(), &mut entry) };
    while more != 0 {
        let len = entry
            .szExeFile
            .iter()
            .position(|&x| x == 0)
            .unwrap_or(entry.szExeFile.len());
        let leaf = OsString::from_wide(&entry.szExeFile[..len]);
        if let Some(name) = [MAIN, MCP]
            .into_iter()
            .find(|name| leaf.eq_ignore_ascii_case(OsStr::new(name)))
        {
            stop_matching(entry.th32ProcessID, &root.join(name))?;
        }
        more = unsafe { Process32NextW(snapshot.as_raw_handle(), &mut entry) };
    }
    let error = io::Error::last_os_error();
    if error.raw_os_error() != Some(ERROR_NO_MORE_FILES as i32) {
        return Err(error);
    }
    Ok(())
}

pub fn wait_replaceable(path: &Path) -> io::Result<()> {
    for attempt in 0..40 {
        if !cache::regular_file(path)? {
            return Ok(());
        }
        match fs::OpenOptions::new()
            .read(true)
            .write(true)
            .share_mode(0)
            .open(path)
        {
            Ok(_) => return Ok(()),
            Err(err) if attempt == 39 => return Err(err),
            Err(_) => thread::sleep(Duration::from_millis(250)),
        }
    }
    unreachable!()
}
