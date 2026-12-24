#!/bin/bash
# Install MBP Care (sudo ./install-care.sh) or remove it (sudo ./install-care.sh --remove).
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "run with sudo" >&2; exit 1; }
cd "$(dirname "$0")"
id=io.github.scenegore.t1linux
if [ "${1:-}" = --remove ]; then
    systemctl disable --now mbp-care-boot.timer || true
    systemctl --global disable mbp-care-notify.service || true
    rm -f /usr/local/bin/mbp-care /usr/local/bin/mbp-care-gui /etc/systemd/system/mbp-care-boot.{service,timer} \
        /etc/systemd/user/mbp-care-notify.service /usr/share/polkit-1/actions/$id.care.policy \
        /usr/local/share/applications/$id.Care.desktop /usr/local/share/icons/hicolor/scalable/apps/$id.Care.svg \
        /boot/loader/entries/mbp-care-rescue.conf
    sed -i 's/^UPDATEDEFAULT=no/UPDATEDEFAULT=yes/' /etc/sysconfig/kernel
    systemctl daemon-reload
    echo "Removed. Saved data stays in /var/lib/mbp-care; restore points stay in mbp-care-snapshots on the disk."
    exit
fi
install -m 0755 mbp-care mbp-care-gui /usr/local/bin/
install -m 0644 mbp-care-boot.service mbp-care-boot.timer /etc/systemd/system/
install -m 0644 mbp-care-notify.service /etc/systemd/user/
install -m 0644 $id.care.policy /usr/share/polkit-1/actions/
install -D -m 0644 $id.Care.desktop /usr/local/share/applications/$id.Care.desktop
install -D -m 0644 $id.Care.svg /usr/local/share/icons/hicolor/scalable/apps/$id.Care.svg
# A new kernel must not become the default by itself: MBP Care gives it one trial start first.
sed -i 's/^UPDATEDEFAULT=.*/UPDATEDEFAULT=no/' /etc/sysconfig/kernel
restorecon -R /usr/local/bin/mbp-care* /etc/systemd /usr/share/polkit-1/actions /usr/local/share
systemctl daemon-reload
systemctl enable mbp-care-boot.timer
systemctl --global enable mbp-care-notify.service
update-desktop-database -q /usr/local/share/applications || true
echo "Installed. While everything works, run: sudo mbp-care baseline"
