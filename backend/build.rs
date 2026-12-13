fn main() {
    // SQLx embeds migrations at compile time. Track new files as well as edits.
    println!("cargo:rerun-if-changed=migrations");
}
