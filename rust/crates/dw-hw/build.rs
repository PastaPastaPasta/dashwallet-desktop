fn main() {
    println!("cargo:rerun-if-changed=trezor.proto");
    prost_build::compile_protos(&["trezor.proto"], &["."]).expect("Trezor wire types");
}
