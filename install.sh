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

# v4l2loopback (not in Fedora): the virtual "FaceTime HD Camera" that mbp-camera feeds.
# Pinned release, checked against the hash of the tarball the reference machine runs.
v4l2l=0.15.4
v4l2l_sha=21a17702648aa6a937b88a93bd71ef9f547815ead28719cafcfcc247396643dc
if ! dkms status v4l2loopback/$v4l2l | grep -q .; then
    tmp=$(mktemp -d)
    run curl -sSLf -o "$tmp/v4l2l.tar.gz" https://github.com/umlaeute/v4l2loopback/archive/refs/tags/v$v4l2l.tar.gz
    [ $dry = 1 ] || echo "$v4l2l_sha  $tmp/v4l2l.tar.gz" | sha256sum -c --quiet || die "v4l2loopback tarball hash mismatch"
    run tar -xzf "$tmp/v4l2l.tar.gz" -C /usr/src
    run dkms add v4l2loopback/$v4l2l
    rm -rf "$tmp"
fi
run dkms install v4l2loopback/$v4l2l -k "$kver"
# decoder for mbp-camera: v4l2src (good), videoconvert (base), openh264dec (Cisco repo, on by default)
run dnf -y install gstreamer1-plugins-good gstreamer1-plugins-base gstreamer1-plugin-openh264

# --- 2. helper scripts, units, rules, configs -------------------------------------------
for f in "$here"/files/bin/*; do run install -D -m 0755 "$f" /usr/local/sbin/$(basename "$f"); done
for f in "$here"/files/systemd/*.service; do run install -D -m 0644 "$f" /etc/systemd/system/$(basename "$f"); done
for f in "$here"/files/systemd/mbp-tb-sleep.service.d/*.conf; do   # timeout + post-resume refresh
    run install -D -m 0644 "$f" /etc/systemd/system/mbp-tb-sleep.service.d/$(basename "$f"); done
for f in "$here"/files/polkit/*.rules; do   # Touch Bar cleaning mode without a password prompt
    run install -D -m 0644 "$f" /etc/polkit-1/rules.d/$(basename "$f"); done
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
    case $(basename "$f") in applespi-iso.conf) [ "${MBP_ISO:-0}" = 1 ] || continue ;; esac  # ISO keyboards only
    run install -D -m 0644 "$f" /etc/modprobe.d/$(basename "$f")
done
for f in "$here"/files/modules-load.d/*.conf; do run install -D -m 0644 "$f" /etc/modules-load.d/$(basename "$f"); done
for f in "$here"/files/wireplumber/*.conf; do          # hide the raw H.264 T1 camera from apps
    run install -D -m 0644 "$f" /etc/wireplumber/wireplumber.conf.d/$(basename "$f"); done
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
units="$units mbp-camera.service"   # T1 camera usable in normal apps (decodes H.264 only while an app streams)
# mbp-tb-refresh.service is not enabled: mbp-tb-sleep starts it after each resume (95-refresh.conf)
# mbp-escape-remap.service is opt-in: key left of 1 = real Escape in every app (games too);
#   enable it and set the Touch Bar extension's keyboard-escape to none (else ` is remapped twice)
[ $has_dgpu = 1 ] && units="$units mbp-dgpu-sleep.service"
systemctl cat t1-touchbar-hw.service >/dev/null 2>&1 && units="$units mbp-t1-sleep.service"
run systemctl enable $units
run systemctl --global enable mbp-audio-jackfix.service   # mic after headset plug/unplug while recording
run systemctl --global enable mbp-ac-idle.service        # no screen dim/blank on the charger (desk with monitors)
run udevadm control --reload
run dracut -f /boot/initramfs-$kver.img "$kver"

echo
echo "Done. Remaining manual steps (docs/INSTALL.md): rEFInd + gpu-power-prefs (Intel panel at"
echo "boot), Wi-Fi NVRAM, snd_hda_macbookpro + its S3 patch, t1bridge + its patches. Then reboot"
echo "and run: sudo tools/mbp-check --power"
