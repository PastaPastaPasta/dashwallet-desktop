//! Minimal Tauri IPC test harness (`Demo`, `invoke`, `offline_settings`).

use std::collections::HashSet;
use std::sync::Arc;
use std::time::Instant;

use dw_engine::DashNetwork;
use dw_vault::{KdfParams, KdfPolicy, MemoryOsStore, VaultConfig};
use serde_json::{Value, json};
use tauri::test::{MockRuntime, mock_context, noop_assets};
use tauri::webview::InvokeRequest;
use tauri::{App, Manager, WebviewWindow};

use crate::error::ErrorCode;
use crate::launch::LaunchOptions;

pub(crate) struct Demo {
    webview: WebviewWindow<MockRuntime>,
    app: App<MockRuntime>,
    _dir: tempfile::TempDir,
}

/// Unreachable local endpoints: nothing leaves the machine.
pub(crate) fn offline_settings() -> Value {
    json!({
        "dapiAddresses": ["http://127.0.0.1:1"],
        "quorumUrl": "http://127.0.0.1:1",
        "spvPeers": ["127.0.0.1:1"],
        "noPlatform": true,
    })
}

#[allow(dead_code)]
impl Demo {
    pub(crate) fn new() -> Self {
        Self::launched(|_, _| {})
    }

    pub(crate) fn launched(edit: impl FnOnce(&mut LaunchOptions, &std::path::Path)) -> Self {
        Self::launched_in(dw_testutil::private_tempdir(), edit)
    }

    fn launched_in(
        dir: tempfile::TempDir,
        edit: impl FnOnce(&mut LaunchOptions, &std::path::Path),
    ) -> Self {
        Self::start(dir, edit, true)
    }

    pub(crate) fn open_unready(edit: impl FnOnce(&mut LaunchOptions, &std::path::Path)) -> Self {
        Self::start(dw_testutil::private_tempdir(), edit, false)
    }

    fn start(
        dir: tempfile::TempDir,
        edit: impl FnOnce(&mut LaunchOptions, &std::path::Path),
        wait_engine: bool,
    ) -> Self {
        let mut launch = LaunchOptions {
            data_dir: Some(dir.path().join("data")),
            network: DashNetwork::Regtest,
            ..LaunchOptions::default()
        };
        edit(&mut launch, dir.path());
        let vault = VaultConfig {
            kdf: KdfPolicy::Fixed(KdfParams::TEST),
            os_store: Arc::new(MemoryOsStore::new()),
            ..VaultConfig::default()
        };
        let mut app = crate::builder_with_vault::<MockRuntime>(launch, Instant::now(), vault)
            .enable_macos_default_menu(false)
            .build(mock_context(noop_assets()))
            .expect("app");
        #[allow(deprecated)]
        app.run_iteration(|_, _| {});
        if wait_engine {
            let state = app.state::<crate::state::AppState>();
            tauri::async_runtime::block_on(state.engine.wait()).expect("the engine starts");
        }
        let webview = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .expect("webview");
        Demo {
            webview,
            app,
            _dir: dir,
        }
    }

    pub(crate) fn call(&self, cmd: &str, args: Value) -> Result<Value, Value> {
        invoke(&self.webview, self.app.invoke_key(), cmd, args)
    }

    pub(crate) fn ok(&self, cmd: &str, args: Value) -> Value {
        self.call(cmd, args)
            .unwrap_or_else(|e| panic!("{cmd} failed: {e}"))
    }

    pub(crate) fn err(&self, cmd: &str, args: Value, code: &str) -> Value {
        let e = match self.call(cmd, args) {
            Ok(v) => panic!("{cmd} succeeded with {v}; expected {code}"),
            Err(e) => e,
        };
        assert_app_error(&e);
        assert_eq!(e["code"], code, "{cmd}: {e}");
        e
    }

    pub(crate) fn handle(&self) -> &tauri::AppHandle<MockRuntime> {
        self.app.handle()
    }

    pub(crate) fn state(&self) -> tauri::State<'_, crate::state::AppState> {
        self.app.state::<crate::state::AppState>()
    }

    pub(crate) fn open(&self) -> Value {
        self.ok("open_network", json!({ "settings": offline_settings() }))
    }

    pub(crate) fn events(&self) -> Arc<std::sync::Mutex<Vec<String>>> {
        use tauri::Listener;
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        for event in [crate::bridge::EVENT, crate::shell::EVENT] {
            let seen = Arc::clone(&seen);
            self.app.listen_any(event, move |e| {
                seen.lock().unwrap().push(e.payload().to_owned());
            });
        }
        seen
    }
}

pub(crate) fn invoke(
    webview: &WebviewWindow<MockRuntime>,
    invoke_key: &str,
    cmd: &str,
    args: Value,
) -> Result<Value, Value> {
    let response = tauri::test::get_ipc_response(
        webview,
        InvokeRequest {
            cmd: cmd.into(),
            callback: tauri::ipc::CallbackFn(0),
            error: tauri::ipc::CallbackFn(1),
            url: "tauri://localhost".parse().unwrap(),
            body: tauri::ipc::InvokeBody::Json(args),
            headers: Default::default(),
            invoke_key: invoke_key.to_string(),
        },
    );
    response.map(|b| b.deserialize::<Value>().expect("JSON result"))
}

#[allow(dead_code)]
pub(crate) fn assert_app_error(e: &Value) {
    let codes: HashSet<&str> = ErrorCode::all().iter().map(|c| c.as_str()).collect();
    let code = e["code"]
        .as_str()
        .unwrap_or_else(|| panic!("not an AppError: {e}"));
    assert!(codes.contains(code), "{code} is not in ErrorCode");
    assert!(e["message"].is_string(), "{e}");
    assert!(e.get("data").is_some(), "{e}");
}
