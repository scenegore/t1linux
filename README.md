# t1linux

Making Linux feel at home on the T1-era Touch Bar MacBook Pros: real S3 sleep with USB-C
devices left plugged in, the Radeon off when idle but there for external screens and PRIME,
Touch Bar, Touch ID, audio, Wi-Fi, and battery life that doesn't embarrass anyone.

> **Only the 2016 15" (MacBookPro13,3) has been worked on so far.** Everything here runs on
> one reference machine (Fedora 45, kernel 7.3.8), and the installer hasn't been run on a
> clean install yet. The other T1 models (13,2, 14,2, 14,3) are the goal, not the reality. See
> [docs/STATUS.md](docs/STATUS.md) for what works, what doesn't, and what still needs testing.

> [!WARNING]
> **This is a work in progress and a passion project, not a finished product.** I'm one person
> doing this in my free time because I love this laptop. Everything here worked on *my*
> MacBook, but that doesn't mean it will work on yours: a different board revision, firmware,
> kernel or distro can behave differently. These scripts load kernel modules, change boot
> settings and touch power management, so read what you run and keep a backup.
>
> **Use it at your own risk. I'm not responsible for any damage** to your hardware, data or
> installation. The software is provided as is, without any warranty (see [LICENSE](LICENSE),
> GPL-2.0).

## Why this exists

I wanted my 2016 MacBook Pro to be a laptop I actually enjoy using on Linux, not one that
mostly works. It's my daily driver now: it sleeps and wakes properly with things plugged in,
the battery gets through a day of school, and the Touch Bar, Touch ID, audio and Wi-Fi all
just work. I'm really happy with how it turned out, and I hope it does the same for your
machine.

## At a glance

Full table with notes: [docs/STATUS.md](docs/STATUS.md).

**Working**

- Real S3 deep sleep (lid, menu, idle), including with USB-C hubs, drives and monitors left plugged in
- Battery: ~9 W idle (~6.8 h), ~14 W YouTube (~4.3 h), ~1 %/h asleep (3-4 days)
- Low-power idle states (PC6/PC7) at boot and after every wake on kernel 6.19 (not on 7.3 with the Thunderbolt chips on; see docs/STATUS.md)
- Radeon fully off when idle, wakes for external monitors and for apps you launch on it (see below)
- Internal panel on Intel, external monitors on USB-C, monitor attached at power-on
- All four USB-C ports: data, charging, hotplug
- Keyboard (incl. ISO), backlight, touchpad and gestures
- Touch Bar (also on the login screen and after sleep), Touch ID enrolment, Touch ID for sudo and unlock
- Touch Bar settings (app grid → **Touch Bar**): hide the Escape key and use the ` key (left of 1) or Caps Lock as Escape instead
- Speakers (also after sleep), headphone jack, internal mic, headset (EarPods) mic, Wi-Fi 2.4 + 5 GHz (also after sleep)
- FaceTime camera in Snapshot and other apps (see [Camera](#camera); a bit choppy)
- eduroam and other WPA2-Enterprise networks (see [Wi-Fi: eduroam](#wi-fi-eduroam-and-wpa2-enterprise))

**Works, still needs a longer or hand test**

- Optional Touch Bar extras, all off or macOS-like by default (switch on in app grid → **Touch Bar**): notifications on the Touch Bar instead of on screen, tap opens the app (banner, full width or badges; follows Do Not Disturb), now playing, pick and order the Control Strip buttons (screenshot, lock, Do Not Disturb, Night Light, mic mute, …), F1–F12 as the default view, button size, themes (macOS, Graphite, OLED outlines, high contrast, GNOME accent, Nord, Dracula, Gruvbox, Catppuccin), accent colour, corner shape and icon sets (Touch Bar symbols, the GNOME icon theme or any installed one)
- Thunderbolt chips powered off on battery when nothing is plugged in (saves ~1.4 W)
- Touch ID at the lock screen right after sleep, palm rejection (no problems so far)
- HDMI/DP audio, Bluetooth pairing and audio
- Thunderbolt 3 devices (docks, eGPUs): no device to test with

**Not working / not done**

- Hibernate
- Kernel 7.3 (Fedora 45): modules build automatically through DKMS; Radeon wake-up fix for 7.x being tested
- Bluetooth firmware patch file missing (runs at default speed)
- Going to sleep takes ~15 s (Thunderbolt power-down)
- Only tested on MacBookPro13,3; PCI addresses are hardcoded for it
- `install.sh` is a draft and hasn't been run on a clean install

## Running apps and games on the Radeon

The desktop and apps run on the Intel GPU; the Radeon sleeps until something asks for it.
To run one app on the Radeon (it still shows on the internal screen through PRIME):

- **GNOME:** right-click the app in the app grid or dash and choose
  *Launch using Discrete Graphics Card* (needs `switcheroo-control`, on by default on Fedora).
- **Terminal, once:** `DRI_PRIME=1 <command>`, or for a Flatpak
  `DRI_PRIME=1 flatpak run <app-id>`.
- **Always, for one Flatpak:** `flatpak override --user --env=DRI_PRIME=1 <app-id>`
  (undo with `flatpak override --user --unset-env=DRI_PRIME <app-id>`).

Works for OpenGL and Vulkan. Check it took effect with
`cat /sys/bus/pci/devices/0000:01:00.0/power/runtime_status`: `active` while the app runs,
`suspended` again a few seconds after it closes. The Radeon adds several watts, so on
battery expect noticeably shorter runtime.

**Stop GTK4 apps from waking the Radeon.** GTK 4.16 and newer draw with Vulkan by default.
Starting Vulkan makes the Radeon's driver open the GPU to list it, so every GTK4 app start
(Settings, Files, Calculator, most GNOME and Flatpak apps) wakes the Radeon for about 6 s
and the draw jumps to 15-20 W. GTK's OpenGL renderer uses only the Intel GPU and works
just as well here:

```sh
mkdir -p ~/.config/environment.d
echo GSK_RENDERER=gl > ~/.config/environment.d/50-gsk-renderer.conf    # host apps
flatpak override --user --env=GSK_RENDERER=ngl                         # all Flatpaks
```

(GTK 4.18 and later call the OpenGL renderer `gl` and only warn about `ngl`; Flatpaks keep
`ngl` because in older GTK runtimes `gl` still means the old, slower OpenGL renderer.)

Log out and back in for host apps to pick it up. Measured with Calculator: 6 s of Radeon
time per start before, 0 after. Apps you start on the Radeon on purpose (`DRI_PRIME=1`) are
unaffected. Undo: delete the file and run `flatpak override --user --unset-env=GSK_RENDERER`.

**Known exception: Discord.** The Discord app (tested: the Flathub build) opens the Radeon
itself at every start, so it wakes for about 12-15 s and the draw peaks around 17 W. This
comes from the GPU check in the Chromium that Electron apps bundle, so Electron-based
Discord clients do it too (Equibop: about 9 s per start). None of these change it: Wayland mode
(`--ozone-platform=wayland`), turning off hardware acceleration (`--disable-gpu`),
or limiting Vulkan to Intel. Each start costs about 0.03 Wh, so it is not worth working
around. Discord in a browser tab (tested with Zen, a Firefox-based browser) does not wake
the Radeon.

Short spikes of 15-20 W right after login are normal too: GNOME starts up and the
auto-brightness begins high. It settles to idle (about 8 W) within half a minute.

## Camera

The T1 FaceTime camera (t1bridge's driver) only streams H.264, and almost no app takes
that: GNOME Snapshot, browsers and Discord ask for raw frames and show nothing. The fix
here is `mbp-camera`, a small service that owns a virtual camera called **FaceTime HD
Camera** ([v4l2loopback](https://github.com/umlaeute/v4l2loopback), built with DKMS) and
decodes the real camera into it, but **only while an app is streaming from it**:

- nothing uses the camera: the camera is off, nothing is decoded, the service sleeps
  (measured: 0 CPU, 0 wakeups)
- an app starts the camera: decoding starts (picture after ~2-3 s), 640x480 at 30 fps
- the app stops: the camera turns off again ~2 s later

The raw H.264 camera is hidden from apps (udev + WirePlumber rule), so they only offer the
working one. Cost while in use (CPU package power, software decoding with OpenH264):
640x480 ~+2 W, 1280x720 ~+10 W. The default is 640x480; for 720p:

```
sudo systemctl edit mbp-camera     # add: [Service] Environment=MBP_CAMERA_SIZE=1280x720
```

Logs: `journalctl -u mbp-camera`. Hardware decoding would make 720p cheap, but Fedora's
Intel VA-API driver ships without H.264.

## Wi-Fi: eduroam and WPA2-Enterprise

Out of the box the BCM43602 cannot join many WPA2-Enterprise networks, eduroam included.
The log shows `CTRL-EVENT-ASSOC-REJECT ... status_code=16` over and over, and the password
is never even sent. The cause: these access points offer both WPA-EAP and the newer
WPA-EAP-SHA256. NetworkManager always offers SHA256 as well (setting `pmf` to `disable`
does not stop it), wpa_supplicant prefers it, and the card's 2015 firmware cannot do it, so
the firmware refuses the connection.

`mbp-wifi-akmfix.service` (installed and enabled by `install.sh`) watches wpa_supplicant
over D-Bus and removes `WPA-EAP-SHA256` and `WPA-PSK-SHA256` from every network it is given
on a `brcmfmac` card, right before it connects. Plain WPA-EAP then works first try. It
changes nothing in the driver, NetworkManager or your connection profiles, and does nothing
on other Wi-Fi cards. Its log: `journalctl -u mbp-wifi-akmfix`.

**Set up eduroam with certificate checking.** Without it, a fake "eduroam" hotspot can
collect your login. Most institutions use a certificate from a public authority, so you
can trust the system certificates and pin the server name (ask your IT department, or look
for `CTRL-EVENT-EAP-PEER-CERT depth=0 subject='/CN=...'` in `journalctl -u wpa_supplicant`
after one connect):

```sh
nmcli con modify eduroam 802-1x.system-ca-certs yes \
    802-1x.domain-suffix-match radius.your-school.example
```

If your institution has an eduroam CAT profile (<https://cat.eduroam.org>), its Linux
installer sets this up for you.

## What's in here

| Path | What |
|---|---|
| `modules/` | small out-of-tree kernel modules (GPL) |
| `files/` | helper scripts, systemd units, udev rules, modprobe/dracut configs, rEFInd config, SELinux policy |
| `patches/` | patches for upstream projects (t1bridge, snd_hda_macbookpro) |
| `tools/mbp-check` | non-interactive health check (run after install, after updates, after sleep) |
| `tools/mbp-dump-vbt` | copies this machine's Intel VBT for boots where the firmware starts the Radeon |
| `install.sh` | installer for the parts this repo owns (draft) |
| `docs/` | status, install guide, manual test checklist, battery measurements |

### Kernel modules

| Module | Why |
|---|---|
| `mbp_baco` | Apple's Radeon VBIOS lacks the BACO capability bit, so amdgpu never runtime-suspends the GPU. Forces BACO + PX/ATPX via gmux (~6 W saved) |
| `mbp_dgpu_pm` | fixes a DRM open race during Radeon resume (would kill the external screen for the session) and lets a runtime-suspended Radeon stay suspended through S3; on kernel 7.x waits for the Radeon's PCIe link after gmux powers it on (otherwise its BARs are lost and amdgpu hangs with "asic init failed") |
| `mbp_gmux_igd` | before i915 loads: keeps the panel mux on Intel and sets `DDI_A_4_LANES` when the firmware booted the Radeon (otherwise the 2880x1800 panel is rejected at 2 lanes) |
| `mbp_iecs` | talks to the Thunderbolt/USB-C PD controllers through the Alpine Ridge mailbox (SSPS power-state commands around S3) |
| `mbp_tbpwr` | Thunderbolt power helpers used by the sleep scripts |

### How S3 with USB-C devices works

Linux alone wedges a Thunderbolt side if a USB-C data device is attached across S3: the
Alpine Ridge controller never re-links until a reboot. macOS avoids this by telling the
firmware the controller is going to sleep. `mbp-tb off` (run by `mbp-tb-sleep.service`
before `sleep.target`) does the same: it disables in-use USB ports, removes the TB PCI
subtree, calls the firmware's `TBTC(5)` (GO2SX) for each side, and lets the root port power
the chip down. `mbp-tb on` reverses this after resume.

## Model coverage

Built and tested on **MacBookPro13,3** only (so far). MacBookPro13,2 (13" with Touch Bar) shares the
T1, Touch ID, Thunderbolt and audio parts but has no Radeon; MacBookPro13,1 has no T1. PCI
addresses are currently hardcoded for 13,3. Reports from other models are welcome.

## Upstream projects used

- [t1bridge](https://github.com/standardagents/t1bridge): Touch Bar, Touch ID, camera on the T1 (+ `patches/t1bridge`)
- [snd_hda_macbookpro](https://github.com/davidjo/snd_hda_macbookpro): CS8409 audio (+ `patches/snd_hda_macbookpro`)
- [rEFInd](https://www.rodsbooks.com/refind/): used only for `spoof_osx_version`
- BCM43602 board NVRAM from the community (see docs/INSTALL.md)
- [mbp-2016-linux](https://github.com/Dunedan/mbp-2016-linux): the hardware state overview this started from

## License

GPL-2.0 for everything (see [LICENSE](LICENSE)). The kernel modules have to be GPL anyway: they use GPL-only kernel interfaces.
