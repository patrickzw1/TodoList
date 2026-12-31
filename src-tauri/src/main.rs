#![cfg_attr(
    all(target_os = "windows", not(debug_assertions)),
    windows_subsystem = "windows"
)]

fn main() {
    #[cfg(windows)]
    if let Some(code) = todolist_installer::finish_from_args(cfg!(feature = "production")) {
        std::process::exit(code);
    }
    todolist_desktop_lib::run();
}
