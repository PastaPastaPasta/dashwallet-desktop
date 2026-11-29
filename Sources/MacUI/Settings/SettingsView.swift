// Wallet encryption controls and their sheets (QT-111/113): the vault
// section of the Options Security tab, Encrypt Wallet, Change Passphrase and
// Show Recovery Phrase.
#if os(macOS)
import DashUIMac
import DesignTokens
import PlatformServices
import PlatformServicesMac
import SwiftUI
import WalletFeatures
import WalletRuntime

/// The vault's encryption state with Encrypt Wallet, Change Passphrase and
/// Show Recovery Phrase (the Options Security tab).
struct VaultSettingsSection: View {
    let settings: SettingsViewModel
    let screenCapture: (any ScreenCaptureGuard)?
    @State private var sheet: SheetItem?

    var body: some View {
        Section {
            LabeledContent(MacStrings.Settings.vault) {
                Text(vaultText)
            }
            HStack {
                if settings.vault?.encrypted == false {
                    Button(MacStrings.Menu.encryptWallet) { sheet = SheetItem(route: .encryptWallet) }
                }
                if settings.vault?.encrypted == true {
                    Button(MacStrings.Menu.changePassphrase) { sheet = SheetItem(route: .changePassphrase) }
                }
                Button(MacStrings.Menu.showRecoveryPhrase) { sheet = SheetItem(route: .showRecoveryPhrase) }
                    .disabled(settings.vault == nil || settings.vault?.state == .noVault)
            }
            if let info = settings.infoMessage {
                Text(info).foregroundStyle(Color.dash.successText)
            }
        }
        .sheet(item: $sheet) { item in
            SecuritySheet(route: item.route, settings: settings, screenCapture: screenCapture, onClose: { sheet = nil })
        }
    }

    private var vaultText: String {
        guard let vault = settings.vault else { return MacStrings.App.unknown }
        if vault.state == .noVault { return MacStrings.Settings.noVault }
        return vault.encrypted ? MacStrings.Settings.encrypted : MacStrings.Settings.unencrypted
    }
}

/// Encrypt Wallet, Change Passphrase and Show Recovery Phrase (QT-111/113).
struct SecuritySheet: View {
    let route: SheetRoute
    let settings: SettingsViewModel
    var screenCapture: (any ScreenCaptureGuard)?
    let onClose: () -> Void

    var body: some View {
        Group {
            switch route {
            case .encryptWallet: EncryptWalletForm(settings: settings, onClose: onClose)
            case .changePassphrase: ChangePassphraseForm(settings: settings, onClose: onClose)
            case .showRecoveryPhrase: RevealPhraseView(settings: settings, screenCapture: screenCapture, onClose: onClose)
            case .signMessage, .verifyMessage, .sendingAddresses, .receivingAddresses, .settings:
                // Separate windows on macOS; never presented as a sheet.
                EmptyView().onAppear(perform: onClose)
            }
        }
        .padding(DashSpacing.xl)
        .frame(width: 460)
    }
}

private struct EncryptWalletForm: View {
    let settings: SettingsViewModel
    let onClose: () -> Void
    @State private var passphrase = ""
    @State private var confirmation = ""

    var body: some View {
        VStack(alignment: .leading, spacing: DashSpacing.m) {
            Text(MacStrings.Menu.encryptWallet.replacingOccurrences(of: "…", with: "")).dashFont(.title3)
            PassphraseField(label: MacStrings.Common.newPassphrase, text: $passphrase)
            PassphraseField(label: MacStrings.Common.repeatPassphrase, text: $confirmation)
            SystemNotice(text: L10n.Onboarding.encryptWarning, tone: .warning)
            FormMessages(settings: settings)
            HStack {
                Spacer()
                Button(MacStrings.Common.cancel, action: onClose).keyboardShortcut(.cancelAction)
                Button(MacStrings.Common.ok) {
                    Task {
                        await settings.encryptWallet(passphrase: passphrase, confirmation: confirmation)
                        if settings.errorMessage == nil { onClose() }
                    }
                }
                .keyboardShortcut(.defaultAction)
                .disabled(passphrase.isEmpty)
            }
        }
    }
}

private struct ChangePassphraseForm: View {
    let settings: SettingsViewModel
    let onClose: () -> Void
    @State private var old = ""
    @State private var new = ""
    @State private var confirmation = ""

    var body: some View {
        VStack(alignment: .leading, spacing: DashSpacing.m) {
            Text(MacStrings.Menu.changePassphrase.replacingOccurrences(of: "…", with: "")).dashFont(.title3)
            PassphraseField(label: MacStrings.Common.oldPassphrase, text: $old)
            PassphraseField(label: MacStrings.Common.newPassphrase, text: $new)
            PassphraseField(label: MacStrings.Common.repeatPassphrase, text: $confirmation)
            FormMessages(settings: settings)
            HStack {
                Spacer()
                Button(MacStrings.Common.cancel, action: onClose).keyboardShortcut(.cancelAction)
                Button(MacStrings.Common.ok) {
                    Task {
                        await settings.changePassphrase(old: old, new: new, confirmation: confirmation)
                        if settings.errorMessage == nil { onClose() }
                    }
                }
                .keyboardShortcut(.defaultAction)
                .disabled(old.isEmpty || new.isEmpty)
            }
        }
    }
}

private struct FormMessages: View {
    let settings: SettingsViewModel

    var body: some View {
        if let error = settings.errorMessage {
            Text(error).dashFont(.footnote).foregroundStyle(Color.dash.errorText)
        }
    }
}

/// Shows the phrase after authorization; the words exist only while shown.
/// Screen-capture protection is established before the phrase is fetched
/// (IOS-006, U-02 D15/D27).
private struct RevealPhraseView: View {
    let settings: SettingsViewModel
    let screenCapture: (any ScreenCaptureGuard)?
    let onClose: () -> Void
    @State private var passphrase = ""
    @State private var words: [String] = []
    @State private var bip39 = ""
    @State private var captureProtected = false
    @State private var revealing = false

    var body: some View {
        VStack(alignment: .leading, spacing: DashSpacing.m) {
            Text(MacStrings.Settings.phraseTitle).dashFont(.title3)
            if words.isEmpty {
                if settings.needsPassphrase {
                    Text(L10n.Lock.prompt).dashFont(.subhead)
                    SecureField(MacStrings.Common.passphrase, text: $passphrase)
                        .textFieldStyle(.roundedBorder)
                        .onSubmit(reveal)
                }
                FormMessages(settings: settings)
            } else {
                SystemNotice(text: MacStrings.Settings.phraseWarning, tone: .warning)
                if captureProtected {
                    SystemNotice(text: MacStrings.Onboarding.captureProtected, tone: .info)
                }
                LazyVGrid(columns: Array(repeating: GridItem(.flexible()), count: 3), spacing: DashSpacing.s) {
                    ForEach(Array(words.enumerated()), id: \.offset) { index, word in
                        Text("\(index + 1). \(word)")
                            .font(.system(.body, design: .monospaced))
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
                if !bip39.isEmpty {
                    LabeledContent(MacStrings.Settings.bip39, value: bip39)
                }
            }
            HStack {
                Spacer()
                Button(words.isEmpty ? MacStrings.Common.cancel : MacStrings.Common.done, action: close)
                    .keyboardShortcut(.cancelAction)
                if words.isEmpty && settings.needsPassphrase {
                    Button(MacStrings.Common.ok, action: reveal)
                        .keyboardShortcut(.defaultAction)
                        .disabled(passphrase.isEmpty || revealing)
                }
            }
        }
        .task { await load(passphrase: nil) }
        .onDisappear(perform: hide)
    }

    private func reveal() {
        guard !revealing else { return }
        let text = passphrase
        passphrase = ""
        Task { await load(passphrase: text) }
    }

    private func load(passphrase: String?) async {
        guard !revealing else { return }
        revealing = true
        captureProtected = screenCapture?.setSecretContentVisible(true) ?? false
        guard let revealed = await settings.revealPhrase(passphrase: passphrase) else {
            revealing = false
            if words.isEmpty && captureProtected {
                screenCapture?.setSecretContentVisible(false)
                captureProtected = false
            }
            return
        }
        revealing = false
        words = revealed.phrase.withUnsafeBytes { String(decoding: $0, as: UTF8.self) }
            .split(separator: " ").map(String.init)
        bip39 = revealed.bip39Passphrase.withUnsafeBytes { String(decoding: $0, as: UTF8.self) }
    }

    private func hide() {
        words = []
        bip39 = ""
        if screenCapture != nil {
            screenCapture?.setSecretContentVisible(false)
        }
        captureProtected = false
    }

    private func close() {
        hide()
        onClose()
    }
}
#endif
