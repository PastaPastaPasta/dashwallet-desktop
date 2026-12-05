//! Command-line options of the desktop app.
//!
//! Parsed by hand: the set is small, and the app must ignore the arguments
//! the WebKitGTK and WebView2 runtimes add on some platforms instead of
//! refusing to start.

use std::path::PathBuf;

use dw_engine::DashNetwork;

use crate::dto::ThemeName;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LaunchOptions {
    /// Data root; `None` = the platform app-data directory.
    pub data_dir: Option<PathBuf>,
    /// The network `openNetwork` opens when it names none: `--network`, or
    /// else the saved choice (`dw_engine::network_choice`, read once the
    /// data root is known), or else mainnet.
    pub network: DashNetwork,
    /// `--network` was given: it wins over the saved choice.
    pub network_given: bool,
    /// Render the four gate screens, write every `data-testid` box to this
    /// file and exit (DASHPAY §2.1 G-01). This and the next two are set only
    /// in a build with the `selftest` feature; elsewhere their options are
    /// unknown (E0-13 D17).
    pub selftest: Option<PathBuf>,
    /// Pause this long on each self-test screen after announcing it on
    /// stderr (`dw-app: selftest-screen <theme>/<screen>`), so a harness can
    /// capture the window.
    pub selftest_pause_ms: u32,
    /// The vault passphrase, first line of this file, for `selftest_unlock`:
    /// the self-test then records the unlocked screens and the lock screen
    /// of an encrypted vault. The renderer never sees the passphrase.
    pub selftest_passphrase_file: Option<PathBuf>,
    /// Append what happens to deep links to this file: `received <source>
    /// <scheme>` from the shell, `routed …` from the renderer
    /// (`selftest_link_routed`). The CI link jobs read it (U-01).
    pub selftest_link_trace: Option<PathBuf>,
    /// Links among the arguments (`dash:`, `pay:`, `dashwallet:`,
    /// `dashpay:`), as the OS passes a clicked link. The shell takes them
    /// into its queue at start-up (`shell::links`).
    pub links: Vec<String>,
    /// `--sync` (`Some(true)`) or `--no-sync` (`Some(false)`); see
    /// [`LaunchOptions::starts_spv`].
    pub sync: Option<bool>,
    pub spv_peers: Vec<String>,
    pub dapi_addresses: Vec<String>,
    /// The trusted quorum service, instead of the network's default.
    pub quorum_url: Option<String>,
    /// A PEM CA certificate the SDK trusts for DAPI TLS (E0-02).
    pub ca_cert_path: Option<PathBuf>,
    /// The protocol version the SDK starts at (E0-02).
    pub initial_protocol_version: Option<u32>,
    /// The chain has no Platform (a plain dashd regtest): no DashPay bring-up
    /// or Platform sync when SPV starts (as `dwcli --no-platform`).
    pub no_platform: bool,
    /// dashd's RPC URL (`http://user:password@host:port`), where governance
    /// looks up masternodes' ProRegTxs on regtest, which has no DAPI (MG-02
    /// D80, as `dwcli --collateral-rpc`; MG-09 D28). Regtest only; a launch
    /// flag only, never a renderer setting.
    pub collateral_rpc: Option<String>,
    /// Force an appearance instead of following the system.
    pub theme: Option<ThemeName>,
    /// The window's inner size in logical pixels, instead of the configured
    /// 1280×820. The gate compares element boxes across engines at one
    /// viewport, and the CI runners' desktops are smaller than the default.
    pub window_size: Option<(u32, u32)>,
}

impl Default for LaunchOptions {
    fn default() -> Self {
        Self {
            data_dir: None,
            network: DashNetwork::Mainnet,
            network_given: false,
            selftest: None,
            selftest_pause_ms: 0,
            selftest_passphrase_file: None,
            selftest_link_trace: None,
            links: Vec::new(),
            sync: None,
            spv_peers: Vec::new(),
            dapi_addresses: Vec::new(),
            quorum_url: None,
            ca_cert_path: None,
            initial_protocol_version: None,
            no_platform: false,
            collateral_rpc: None,
            theme: None,
            window_size: None,
        }
    }
}

pub const USAGE: &str = "\
usage: dashpay-desktop [options] [link]
  an option's value follows it as the next argument or after =: --datadir=<dir>
  link                   a dash:, pay:, dashwallet: or dashpay: link to open
  --datadir <dir>        data root (default: the platform app-data directory)
  --network <name>       mainnet | testnet | regtest | devnet-<name> (default: the
                         network chosen in the app, else mainnet)
  --sync                 start SPV after opening the network (the default on
                         mainnet and testnet)
  --no-sync              do not start SPV (tests, CI)
  --spv-peer <ip:port>   connect SPV to this peer only (repeatable)
  --dapi <url>           DAPI endpoint (repeatable)
  --quorum-url <url>     trusted quorum service
  --ca-cert <file>       PEM CA certificate to trust for DAPI TLS (a devnet gateway)
  --protocol-version <n> Platform protocol version to start at
  --no-platform          the chain has no Platform (a plain dashd regtest)
  --collateral-rpc <url> regtest: dashd's RPC, for governance's masternode collaterals
  --theme light|dark     force an appearance
  --window-size <WxH>    the window's inner size in logical pixels (default 1280x820)
  --help                 print this text";

/// The self-test's options: a build with the `selftest` feature only.
#[cfg(feature = "selftest")]
const SELFTEST_USAGE: &str = "
  --selftest <file>      render the gate screens, write element boxes to <file>, exit
  --selftest-pause <ms>  pause on each self-test screen (for screenshots)
  --selftest-passphrase-file <file>
                         the self-test unlocks the vault with this file's first line
  --selftest-link-trace <file>
                         append each deep link's scheme and route to <file>
                         (else to $DW_SELFTEST_LINK_TRACE)";

/// The link trace's file when no `--selftest-link-trace` names one, for a
/// launch the OS starts to open a link.
#[cfg(feature = "selftest")]
pub const LINK_TRACE_ENV: &str = "DW_SELFTEST_LINK_TRACE";

/// The environment, after every option.
const ENV_USAGE: &str = "
environment:
  DW_LOG=<filter>        log to stderr, EnvFilter syntax (e.g. info,dw_engine=debug)";

/// [`USAGE`], plus the self-test's options in a `selftest` build, then the
/// environment.
pub fn usage() -> String {
    #[cfg(feature = "selftest")]
    return format!("{USAGE}{SELFTEST_USAGE}{ENV_USAGE}");
    #[cfg(not(feature = "selftest"))]
    format!("{USAGE}{ENV_USAGE}")
}

impl LaunchOptions {
    /// Whether opening the launch network starts SPV: `--sync` or
    /// `--no-sync` when given, else on for mainnet and testnet (release 0.1:
    /// sync on by default) and off for the developer networks, whose
    /// launches name their peers and pass `--sync` (the self-test and E2E
    /// jobs open regtest without it).
    pub fn starts_spv(&self) -> bool {
        self.starts_spv_on(&self.network)
    }

    /// [`Self::starts_spv`] for opening `network`, which a switch may have
    /// made the window's network instead of the launch's.
    pub fn starts_spv_on(&self, network: &DashNetwork) -> bool {
        self.sync.unwrap_or(matches!(
            network,
            DashNetwork::Mainnet | DashNetwork::Testnet
        ))
    }

    /// The window stays on the launch network: `--network` named it, or a
    /// flag that belongs to one network was given (its SPV peers, DAPI
    /// endpoints, quorum service, CA, protocol version, `--no-platform`,
    /// `--collateral-rpc`), which a switch would otherwise carry over to
    /// the other network. The choice is then saved for a later start only.
    pub fn pinned(&self) -> bool {
        let LaunchOptions {
            network_given,
            spv_peers,
            dapi_addresses,
            quorum_url,
            ca_cert_path,
            initial_protocol_version,
            no_platform,
            collateral_rpc,
            ..
        } = self;
        *network_given
            || !spv_peers.is_empty()
            || !dapi_addresses.is_empty()
            || quorum_url.is_some()
            || ca_cert_path.is_some()
            || initial_protocol_version.is_some()
            || *no_platform
            || collateral_rpc.is_some()
    }

    /// Opens the saved network choice of `root` unless `--network` was
    /// given.
    pub fn apply_network_choice(&mut self, root: &std::path::Path) {
        if self.network_given {
            return;
        }
        if let Some(choice) = dw_engine::network_choice::read_network_choice(root) {
            self.network = choice.network();
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum ParseOutcome {
    /// Boxed: on Windows, `PathBuf` makes the options large.
    Run(Box<LaunchOptions>),
    Help,
}

fn parse_network(s: &str) -> Result<DashNetwork, String> {
    crate::dto::parse_network(s).map_err(|_| {
        "--network: unknown network (mainnet, testnet, regtest or devnet-<name> \
         with a lower-case name)"
            .to_owned()
    })
}

/// How an unknown `--` option reads in an error: its name, when that is
/// letters, digits and `-` only, else a placeholder. No error quotes an
/// argument's value or text that is not a plain option name: the OS may
/// pass a link (a bearer secret, DP5-01 D30) after an option or inside one.
fn option_name(arg: &str) -> &str {
    let name = arg.split_once('=').map_or(arg, |(name, _)| name);
    let plain = name.len() <= 64
        && name[2..]
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-');
    if plain { name } else { "(not shown)" }
}

/// The options that take no value: `--name=value` is an error for them.
const FLAGS: &[&str] = &["--help", "--sync", "--no-sync", "--no-platform"];

/// Parses the arguments after the program name. Unknown arguments that do
/// not start with `--` are ignored (runtimes add some); unknown `--` options
/// are errors. A value option takes its value as the next argument or after
/// the first `=` (`--datadir=<dir>`): Microsoft Edge WebDriver hands a
/// WebView2 app its arguments only as `--name=value` switches. An option
/// without a value refuses one. No error quotes a value (D30).
pub fn parse<I: IntoIterator<Item = String>>(args: I) -> Result<ParseOutcome, String> {
    let mut opts = LaunchOptions::default();
    let mut it = args.into_iter();
    while let Some(arg) = it.next() {
        let (arg, mut inline) = match arg.split_once('=') {
            Some((name, value)) if arg.starts_with("--") => {
                (name.to_owned(), Some(value.to_owned()))
            }
            _ => (arg, None),
        };
        if inline.is_some() && FLAGS.contains(&arg.as_str()) {
            return Err(format!("{arg} takes no value"));
        }
        let mut value = |name: &str| {
            inline
                .take()
                .or_else(|| it.next())
                .filter(|v| !v.is_empty())
                .ok_or_else(|| format!("{name} needs a value"))
        };
        match arg.as_str() {
            "--help" | "-h" => return Ok(ParseOutcome::Help),
            "--datadir" => opts.data_dir = Some(PathBuf::from(value("--datadir")?)),
            "--network" => {
                opts.network = parse_network(&value("--network")?)?;
                opts.network_given = true;
            }
            "--sync" => opts.sync = Some(true),
            "--no-sync" => opts.sync = Some(false),
            "--spv-peer" => opts.spv_peers.push(value("--spv-peer")?),
            "--dapi" => opts.dapi_addresses.push(value("--dapi")?),
            "--quorum-url" => opts.quorum_url = Some(value("--quorum-url")?),
            "--ca-cert" => opts.ca_cert_path = Some(PathBuf::from(value("--ca-cert")?)),
            "--protocol-version" => {
                let v = value("--protocol-version")?;
                opts.initial_protocol_version = Some(
                    v.parse()
                        .map_err(|_| "--protocol-version: not a number".to_owned())?,
                );
            }
            "--no-platform" => opts.no_platform = true,
            "--collateral-rpc" => opts.collateral_rpc = Some(value("--collateral-rpc")?),
            // Without the `selftest` feature these are unknown options (E0-13 D17).
            #[cfg(feature = "selftest")]
            "--selftest" => opts.selftest = Some(PathBuf::from(value("--selftest")?)),
            #[cfg(feature = "selftest")]
            "--selftest-pause" => {
                let v = value("--selftest-pause")?;
                opts.selftest_pause_ms = v
                    .parse()
                    .map_err(|_| "--selftest-pause: not a number".to_owned())?;
            }
            #[cfg(feature = "selftest")]
            "--selftest-passphrase-file" => {
                opts.selftest_passphrase_file =
                    Some(PathBuf::from(value("--selftest-passphrase-file")?))
            }
            #[cfg(feature = "selftest")]
            "--selftest-link-trace" => {
                opts.selftest_link_trace = Some(PathBuf::from(value("--selftest-link-trace")?))
            }
            "--theme" => {
                opts.theme = Some(match value("--theme")?.as_str() {
                    "light" => ThemeName::Light,
                    "dark" => ThemeName::Dark,
                    _ => return Err("--theme: expected light or dark".into()),
                })
            }
            "--window-size" => {
                let v = value("--window-size")?;
                let size = v
                    .split_once('x')
                    .and_then(|(w, h)| w.parse().ok().zip(h.parse().ok()))
                    .filter(|&(w, h)| w > 0 && h > 0);
                opts.window_size =
                    Some(size.ok_or_else(|| "--window-size: expected WxH".to_owned())?);
            }
            other if other.starts_with("--") => {
                return Err(format!("unknown option {}", option_name(other)));
            }
            link if crate::shell::links::link_scheme(link).is_some() => {
                opts.links.push(link.to_owned())
            }
            _ => {}
        }
    }
    if opts.collateral_rpc.is_some() && opts.network != DashNetwork::Regtest {
        return Err("--collateral-rpc: regtest only".into());
    }
    Ok(ParseOutcome::Run(Box::new(opts)))
}
