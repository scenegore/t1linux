# Install guide (draft)

> [!WARNING]
> Work in progress, tested on one machine only. It worked for me, but it may not work for
> you. Use it at your own risk; I'm not responsible for any damage. See the
> [README](../README.md) for the full note.

Order matters: boot setup first (panel on Intel), then this repo's installer, then the
upstream projects. Keep a backup of the ESP and `/boot` before starting, and **never touch
the `EFI/APPLE` folder** (it holds the T1's FDRData, which Touch ID needs).

## 1. Boot with the panel on Intel

The firmware only powers the Intel GPU when it thinks macOS is booting. Install rEFInd's
EFI binary as a small boot stage that spoofs macOS and chains to Fedora's shim:

1. Copy `refind_x64.efi` to `/boot/efi/EFI/refind-mbp/` and `files/refind/refind.conf` next to it.
2. Set the `gpu-power-prefs` NVRAM variable to integrated:
   ```
   VAR=/sys/firmware/efi/efivars/gpu-power-prefs-fa4ce28d-b62f-4c99-9cc3-6815686e30f9
   chattr -i $VAR 2>/dev/null; printf '\x07\x00\x00\x00\x01\x00\x00\x00' > $VAR
   ```
3. Add a boot entry: `efibootmgr -c -d /dev/nvme0n1 -p <ESP partition> -L "Fedora (iGPU)" -l '\EFI\refind-mbp\refind_x64.efi'`

Dual boot note: OpenCore with `LauncherOption=Full` puts itself first in BootOrder every time
it runs. Pick Fedora with Option at power-on, or set BootNext.

## 2. This repo

```
sudo dnf install kernel-devel-$(uname -r) gcc make
sudo ./install.sh --dry-run      # read what it will do
sudo ./install.sh
```

It builds the modules for the running kernel, installs the files, dumps the VBT (boot
without an external monitor attached first), adds `intel_iommu=on,igfx_off mbp_baco.enable=1
mbp_baco.px=1` to the kernel command line, enables the sleep units and rebuilds the initramfs.

## 3. Wi-Fi (BCM43602)

5 GHz is unusable with the stock setup. Install a 13,x board NVRAM file as
`/usr/lib/firmware/updates/brcm/brcmfmac43602-pcie.Apple Inc.-MacBookPro13,3.txt` (and as
`brcmfmac43602-pcie.txt`), with `macaddr=` set to a stable locally administered address.
`files/modprobe.d/brcmfmac-mbp.conf` (`feature_disable=0x82000`) is installed by `install.sh`.
<!-- TODO: link the NVRAM source and check its license before shipping it -->

For eduroam and other WPA2-Enterprise networks, `install.sh` enables `mbp-wifi-akmfix.service`
(needs `python3-gobject`, installed by default on Fedora Workstation). See the README section
"Wi-Fi: eduroam and WPA2-Enterprise", including how to turn on certificate checking.

## 4. Audio (CS8409)

Install [snd_hda_macbookpro](https://github.com/davidjo/snd_hda_macbookpro) with DKMS, after
applying, in order (run `patch -p1` in the snd_hda_macbookpro source directory):

- `patches/snd_hda_macbookpro/0001-reinit-speaker-amps-after-s3.patch`: without it the speakers
  are silent after S3
- `patches/snd_hda_macbookpro/0002-headset-mic-stream.patch`: without it recording stops
  completely while a headset with a mic (e.g. EarPods) is plugged in
- `patches/snd_hda_macbookpro/0003-headset-mic-jack-and-gain.patch`: without it the system never
  switches to the headset mic (the "Mic Jack" always reads unplugged) and the headset mic is
  about 30 dB too quiet. Gain can be changed with the module options `headset_mic_volume`
  (-97..12 dB, default 12) and `headset_mic_boost` (+20 dB, default on)
- `patches/snd_hda_macbookpro/0004-kernel-7.3-jack-list.patch`: needed to build on kernel 7.3+
  (the jack table became a linked list); no change on older kernels
- `patches/snd_hda_macbookpro/0005-offline-kernel-source-cache.patch`: the driver build downloads
  the kernel source from kernel.org; this keeps each download in `/var/cache/snd_hda_macbookpro`
  and uses it from there. Put `linux-<version>.tar.xz` for the next kernel there before an
  offline `dnf system-upgrade`, which has no network while DKMS builds

`install.sh` also enables `mbp-audio-jackfix` for every user. The driver sets up the mic only
when a recording starts, so after a plug change during a recording the service briefly reopens
the input (playback continues).

## 5. Touch Bar, Touch ID, camera (T1)

1. Build [t1bridge](https://github.com/standardagents/t1bridge) with
   `patches/t1bridge/0001-mbp13-fixes.patch` applied (Touch Bar relight after S3, media keys,
   idle dim, Touch ID relay restart after S3, kernel 6.19 build fixes, a macOS-style animated
   Control Strip that is also drawn on the login screen, the desktop scene socket for the
   GNOME extension, and an idle renderer that sleeps instead of polling).
2. Touch ID also needs t1bridge's patched libfprint and fprintd builds.
3. Install `files/modprobe.d/t1bridge.conf`, `files/dracut.conf.d/91-t1bridge.conf`.
4. usbmuxd must not grab the T1: install `files/udev/39-usbmuxd.rules` (the stock rule with
   the `5ac/8600` iBridge match removed).
5. SELinux: `semodule -i files/selinux/t1bridge_fprint.cil`
   Camera in apps: `install.sh` builds v4l2loopback (DKMS, pinned + hash-checked) and
   enables `mbp-camera.service`; see the README's Camera section.
6. Touch Bar on the GDM greeter: add `gdm-greeter`…`gdm-greeter-4` to the `t1bridge` group.
   The greeter shows the renderer's built-in Control Strip (GNOME loads no extensions there),
   in the theme last chosen in the extension: the session renderer stores it in
   `/var/lib/t1bridge-login/theme.json` (directory from the patched `t1bridge.conf` tmpfiles
   entry, `root:t1bridge 2775`; run `systemd-tmpfiles --create` once after installing).
   Desktop integration: install `files/bin/t1bridge-gnome-provider` to `/usr/local/libexec/`
   and `files/systemd/user/t1-touchbar.service.d/` to `/etc/systemd/user/`, and copy
   `files/gnome-extension/t1-touchbar@t1linux` to `~/.local/share/gnome-shell/extensions/`,
   run `glib-compile-schemas` on its `schemas/` folder, copy
   `files/applications/t1linux-tweaks.desktop` to `~/.local/share/applications/`
   (**MacBook Tweaks**: Touch Bar and top bar settings, battery health, helper status;
   the program itself is `files/bin/mbp-tweaks`, installed to `/usr/local/sbin/`) and the icon
   `files/icons/hicolor/scalable/apps/t1linux-touchbar.svg` to
   `~/.local/share/icons/hicolor/scalable/apps/`, log out once, then `gnome-extensions enable t1-touchbar@t1linux`.
7. `authselect enable-feature with-fingerprint`, then enrol with `fprintd-enroll`.
   sudo and permission dialogs show the password field only after Touch ID gives up, 30 s by default.
   To make that 5 s: `authselect create-profile mbp --base-on=local`, add `timeout=5` after `pam_fprintd.so` in
   `/etc/authselect/custom/mbp/system-auth`, then `authselect select custom/mbp with-fingerprint` plus
   your other features (`authselect current` lists them).
8. `systemctl enable mbp-t1-sleep.service` (the installer does this if t1bridge is present).
9. Optional top bar status (battery watts, CPU usage and temperature, iGPU/dGPU in use; never
   wakes the Radeon): copy `files/gnome-extension/mbp-status@t1linux` to
   `~/.local/share/gnome-shell/extensions/`, run `glib-compile-schemas` on its `schemas/` folder,
   log out once (its settings are the **Top Bar** page of MacBook Tweaks), then
   `gnome-extensions enable mbp-status@t1linux`.

## 6. Keyboard layout

ISO keyboards: run `install.sh` with `MBP_ISO=1` to install
`files/modprobe.d/applespi-iso.conf` (`iso_layout=1`). Leave it out on ANSI keyboards:
there it swaps the key left of 1 with the (missing) ISO key. After changing it, run
`sudo dracut --regenerate-all -f`, since the option is also copied into the initramfs.

`mbp-escape-remap` makes the key left of 1 send Escape. Fn + that key still sends `
(and Fn + Shift sends ~). On ISO boards the ISO key next to Left Shift becomes `.

## Verify

Reboot, then `sudo tools/mbp-check --power`, then work through [TESTING.md](TESTING.md).

## After a kernel update

Nothing to do by hand: DKMS builds `mbp-modules`, `snd_hda_macbookpro`, `t1bridge-dkms` and
`v4l2loopback` for the new kernel before its initramfs is made, and the kernel command line comes
from `GRUB_CMDLINE_LINUX`. Check with `dkms status` and `grubby --info=DEFAULT` before rebooting.
Do not version-lock the kernel: updates are safe to take.

- The `snd_hda_macbookpro` build downloads the kernel source (~160 MB, once per kernel, kept in
  `/var/cache/snd_hda_macbookpro`), so a normal `dnf upgrade` needs network. Old tarballs are not
  removed automatically; delete the ones for kernels you no longer have.
- Fedora keeps three kernels: installing a fourth removes the oldest.
- When a kernel is removed, DKMS puts back the stock drivers it replaced into that kernel's
  `/lib/modules/<version>` directory after the kernel itself is gone. The leftover directory is
  harmless and can be deleted (`rpm -qf` shows it belongs to no package).
