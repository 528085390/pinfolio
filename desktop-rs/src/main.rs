#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]
mod drafts;
mod shell;
mod storage;
mod sync;
#[cfg(test)]
mod tests;

fn main() {
    shell::run();
}
