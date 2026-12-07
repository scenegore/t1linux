#!/bin/bash
# install.sh - install the MacBookPro13,x fixes from this repo onto Fedora.
#
# STATUS: DRAFT. Every file it installs is the one running on the reference machine
# (MacBookPro13,3, Fedora 44, kernel 6.19.10), but this script itself has NOT been run on
# a clean install yet. Read it first. Steps that touch EFI, external projects (t1bridge,
# snd_hda_macbookpro, Wi-Fi NVRAM) are NOT automated: see docs/INSTALL.md.
#
#   sudo ./install.sh            install everything below
#   sudo ./install.sh --dry-run  print what would be done
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
dry=0; [ "${1:-}" = --dry-run ] && dry=1
run() { echo "+ $*"; [ $dry = 1 ] || "$@"; }
die() { echo "error: $*" >&2; exit 1; }

[ "$(id -u)" = 0 ] || die "run as root"
model=$(cat /sys/class/dmi/id/product_name)
case "$model" in
    MacBookPro13,3) ;;
    MacBookPro13,*) echo "warning: $model has no Radeon; dGPU parts will be skipped" ;;
    *) die "this repo targets MacBookPro13,x (found: $model)" ;;
esac
grep -q '^ID=fedora' /etc/os-release || echo "warning: only tested on Fedora"
kver=$(uname -r)
has_dgpu=0; [ -e /sys/bus/pci/devices/0000:01:00.0 ] && has_dgpu=1

# --- 1. out-of-tree kernel modules ----------------------------------------------------
# DKMS package mbp-modules (all five; only the configs below decide what loads), so
# every new kernel gets them automatically. dkms pulls kernel-devel-matched, which can
# install the newest kernel too: make sure it is complete (kernel, kernel-modules,
# kernel-modules-extra) before rebooting into it. Mark dkms as user-installed, or
# removing an old kernel-devel-matched later also removes dkms.
command -v dkms >/dev/null || run dnf -y install dkms
run dnf mark user dkms
run rm -rf /usr/src/mbp-modules-0.1
run cp -r "$here/modules" /usr/src/mbp-modules-0.1
dkms status mbp-modules/0.1 | grep -q . || run dkms add mbp-modules/0.1
run dkms install mbp-modules/0.1 -k "$kver"

# --- 2. helper scripts, units, rules, configs -------------------------------------------
for f in "$here"/files/bin/*; do run install -D -m 0755 "$f" /usr/local/sbin/$(basename "$f"); done
for f in "$here"/files/systemd/*.service; do run install -D -m 0644 "$f" /etc/systemd/system/$(basename "$f"); done
for f in "$here"/files/systemd/mbp-tb-sleep.service.d/*.conf; do   # timeout + post-resume refresh
    run install -D -m 0644 "$f" /etc/systemd/system/mbp-tb-sleep.service.d/$(basename "$f"); done
for f in "$here"/files/systemd/user/*.service; do                 # per-user services
    run install -D -m 0644 "$f" /etc/systemd/user/$(basename "$f"); done
for f in "$here"/files/systemd/user/t1-touchbar.service.d/*.conf; do   # GNOME provider
    run install -D -m 0644 "$f" /etc/systemd/user/t1-touchbar.service.d/$(basename "$f"); done
# t1-touchbar is PartOf=graphical-session.target, so logging out stops it; when the user
# manager survives the logout, only graphical-session.target restarts on the next login.
run install -d /etc/systemd/user/graphical-session.target.wants
run ln -sf /usr/lib/systemd/user/t1-touchbar.service \
    /etc/systemd/user/graphical-session.target.wants/t1-touchbar.service
run install -D -m 0755 "$here"/files/system-sleep/mbp-suspend-stamp /usr/lib/systemd/system-sleep/mbp-suspend-stamp
for f in "$here"/files/udev/*.rules; do
    case $(basename "$f") in 39-usbmuxd.rules) continue ;; esac   # only with t1bridge, see docs
    run install -D -m 0644 "$f" /etc/udev/rules.d/$(basename "$f")
done
for f in "$here"/files/modprobe.d/*.conf; do
    case $(basename "$f") in t1bridge.conf) continue ;; esac      # installed with t1bridge
    run install -D -m 0644 "$f" /etc/modprobe.d/$(basename "$f")
done
for f in "$here"/files/dracut.conf.d/*.conf; do
    case $(basename "$f") in 91-t1bridge.conf) continue ;; esac
    run install -D -m 0644 "$f" /etc/dracut.conf.d/$(basename "$f")
done

# --- 3. VBT for boots where the firmware starts the Radeon --------------------------------
if [ $has_dgpu = 1 ]; then
    if [ -e /usr/lib/firmware/i915/mbp13-vbt.bin ]; then echo "VBT already present"
    else run "$here"/tools/mbp-dump-vbt /usr/lib/firmware/i915/mbp13-vbt.bin \
        || echo "warning: VBT dump failed; boot once without an external monitor and run tools/mbp-dump-vbt"; fi
fi

# --- 4. kernel command line ---------------------------------------------------------------
args="intel_iommu=on,igfx_off"
[ $has_dgpu = 1 ] && args="$args mbp_baco.enable=1 mbp_baco.px=1"
run grubby --update-kernel=/boot/vmlinuz-$kver --remove-args="intel_iommu=on" --args="$args"

# --- 5. enable, rebuild initramfs ----------------------------------------------------------
run systemctl daemon-reload
units="mbp-tb-sleep.service mbp-d3cold-off.service mbp-lid-mark.service mbp-lid-guard.service"
units="$units mbp-tbauto.service"   # TB chips off on battery with nothing plugged in; opt out: touch /etc/mbp-tbauto.disable
units="$units mbp-wifi-akmfix.service"   # eduroam / WPA2-Enterprise on the BCM43602 (needs python3-gobject)
# mbp-tb-refresh.service is not enabled: mbp-tb-sleep starts it after each resume (95-refresh.conf)
[ $has_dgpu = 1 ] && units="$units mbp-dgpu-sleep.service"
systemctl cat t1-touchbar-hw.service >/dev/null 2>&1 && units="$units mbp-t1-sleep.service"
run systemctl enable $units
run systemctl --global enable mbp-audio-jackfix.service   # mic after headset plug/unplug while recording
run udevadm control --reload
run dracut -f /boot/initramfs-$kver.img "$kver"

echo
echo "Done. Remaining manual steps (docs/INSTALL.md): rEFInd + gpu-power-prefs (Intel panel at"
echo "boot), Wi-Fi NVRAM, snd_hda_macbookpro + its S3 patch, t1bridge + its patches. Then reboot"
echo "and run: sudo tools/mbp-check --power"
