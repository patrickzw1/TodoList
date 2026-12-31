#[cfg(windows)]
mod coordinator;
#[cfg(windows)]
mod transaction;

#[cfg(windows)]
fn main() -> std::process::ExitCode {
    match coordinator::run() {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{error}");
            std::process::ExitCode::FAILURE
        }
    }
}

#[cfg(not(windows))]
fn main() {
    eprintln!("TodoList's Windows installer is not available on this platform.");
    std::process::exit(1);
}
