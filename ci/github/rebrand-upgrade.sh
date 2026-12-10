#!/usr/bin/env bash
# Exercise the installed-package transition on disposable GitHub Actions runners.
set -euo pipefail

os=${1:?usage: rebrand-upgrade.sh linux|windows NEW_BUNDLE}
bundle=${2:?}
tag=v1.0.0-rc.4
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

case "$os" in
  linux)
    old=dash-wallet-1.0.0-rc.4-linux-amd64.deb
    sha=f839901cd7157b068b0f83b5b1b8691cb0d228adc6d282ab6e8955edcf957bfe
    ;;
  windows)
    old=dash-wallet-1.0.0-rc.4-windows-x64-setup.exe
    sha=1cbe75b0ee16b9740350817a23e4756631841bc2deb153a42c7608953c6773f6
    ;;
  *) exit 2 ;;
esac
curl -fsSL --retry 5 --retry-all-errors --retry-delay 5 --connect-timeout 30 --max-time 120 --retry-max-time 360 "https://github.com/PastaPastaPasta/dashwallet-desktop/releases/download/$tag/$old" -o "$work/$old"
printf '%s  %s\n' "$sha" "$work/$old" | sha256sum -c -

case "$os" in
  linux)
    sudo apt-get install -y "$work/$old"
    test "$(dpkg-query -W -f='${Status}' dash-wallet)" = "install ok installed"
    sudo apt-get install -y "$bundle"
    test "$(dpkg-query -W -f='${Status}' dashpay-desktop)" = "install ok installed"
    if [[ $(dpkg-query -W -f='${Status}' dash-wallet 2>/dev/null || :) == "install ok installed" ]]; then
      echo "the rc.4 package is still installed" >&2
      exit 1
    fi
    test ! -e /usr/bin/dash-wallet
    test -x /usr/bin/dashpay-desktop
    grep -qxF 'Name=DashPay Desktop' /usr/share/applications/dashpay-desktop.desktop
    sudo apt-get remove -y dashpay-desktop
    ;;
  windows)
    install_dir=$(cygpath -u "$LOCALAPPDATA")
    uninstall='HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall'
    MSYS2_ARG_CONV_EXCL='*' "$work/$old" /S
    test -f "$install_dir/Dash Wallet/dash-wallet.exe"
    MSYS2_ARG_CONV_EXCL='*' reg query "$uninstall\Dash Wallet" > /dev/null
    MSYS2_ARG_CONV_EXCL='*' "$bundle" /S /UPDATE
    test -f "$install_dir/DashPay Desktop/dashpay-desktop.exe"
    test ! -e "$install_dir/Dash Wallet/dash-wallet.exe"
    MSYS2_ARG_CONV_EXCL='*' reg query "$uninstall\DashPay Desktop" /v DisplayName
    if MSYS2_ARG_CONV_EXCL='*' reg query "$uninstall\Dash Wallet" > /dev/null 2>&1; then
      echo "the rc.4 uninstall entry is still present" >&2
      exit 1
    fi
    ;;
esac
