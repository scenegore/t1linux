# Status: MacBookPro13,3 (15" 2016, Radeon Pro 450/455/460) on Fedora 44

Reference machine: MacBookPro13,3, Fedora 44, kernel 6.19.10-300.fc44, GNOME (Wayland).
Last full check: 2026-12-06. `tools/mbp-check` 0 failures; two RTC-wake S3 cycles via
`systemctl suspend` with an external monitor (USB-C → Radeon) and a USB-C hub with Ethernet
attached: everything came back.

Legend: ✅ works and verified · 🟡 works, needs a user test · ❌ broken / not done · ➖ not applicable

## Sleep / power

| Feature | State | Notes |
|---|---|---|
| S3 deep sleep (not s2idle) | ✅ | lid and `systemctl suspend`; many cycles over two days |
| S3 with USB-C devices left plugged in | ✅ | firmware GO2SX (`TBTC 5`) per Thunderbolt side before S3. Hub, Ethernet, stick and monitor came back every time. Longer soak still wanted |
| S3 with an external monitor attached | ✅ | Radeon goes direct-complete through S3 (`mbp_dgpu_pm`) |
| No spurious wake on charger | ✅ | TB root-port wake off (`92-mbp-tb-nowake.rules`), T1 USB wake off before S3 |
| Lid opened during the ~15-20 s pre-sleep phase | ✅ | `mbp-lid-guard`: lid closed at sleep start but open before the actual suspend -> suspend cancelled, hooks run their wake path. Suspends started with the lid open are never cancelled |
| Idle / menu sleep with the lid open stays asleep | ✅ | the EC raises a spurious lid event (`_Q20`, GPE 0x6F) a few seconds into S3 with the lid open; `mbp-lid-guard` disarms lid wake for sleeps started with the lid open (keyboard, trackpad, power button still wake it) |
| Charger plugged/unplugged while asleep, lid closed | ⚠️ | wakes the machine; logind puts it back to sleep after the pre-sleep hooks (~1 min). Power source (`ADP1`) shares wake GPE 0x6F with the lid; its EC wake enables (`EWAI`/`EWAR`) are already off and the SMC-owned mask (EC 0x64) ignores writes, so only disarming lid wake would stop it. Kept as is: opening the lid should wake the machine |
| Package C-states PC6/PC7 | 🟡 | kernel 6.19: works with the Thunderbolt chips on. Kernel 7.3: PC6 stays 0 % with the TB chips on (cause unknown; MCHBAR/PCIe/ACPI/LTR/module diffs ruled out); with TB auto-off (default on battery) PC6 is 0 % on both kernels, yet the whole machine draws ~1.4 W less than TB-on without PC6. 6.19 notes: `intel_iommu=on,igfx_off` + ASPM on the TB links; idle ~1.6 W package on AC |
| PC6/PC7 after S3 | ✅ | after each resume `mbp-tb-refresh.service`: soft TB re-cycle (root ports to D3 first, no power cut; the chips come back from the S3 power cut in a state that blocks PC6, +1.1 W) then `mbp-dgpu kick` (one Radeon runtime resume/suspend; it shares the CPU PEG controller with the TB ports and must cycle after them). ~1 min after wake: PC6 ~25 %, 1.5 W. USB-C ports drop out once for a few seconds |
| PC6/PC7 right after boot | 🟡 | 6.19 only, with TB chips on: PC6 30-35 %, PC7 ~16 %, 1.2 W from 1 min after boot (verified 2026-12-06); no extra kick needed |
| Radeon off when idle (BACO) | ✅ | `mbp_baco` forces BACO on the Apple VBIOS; ~6 W saved |
| Thunderbolt chips off when nothing is plugged in (on battery) | 🟡 | `mbp-tbauto.service`: after 30 s on battery with no USB-C device, display or charger, the TB chips are powered down (`mbp-tb off`); a plug event (GPE 0x55 left / 0x56 right, which fire even with the chips off) powers them back on, device usable ~5 s after plugging in. Saves ~1.4 W at idle (8.97 vs 10.38 W). Charging works with the chips off. Before suspend it powers them on so the normal sleep path runs. Opt out: `touch /etc/mbp-tbauto.disable`; status: `sudo mbp-tbauto status`. New 2026-12-06, day-long use pending |
| Battery life measured end to end | ✅ | ~61 Wh pack: idle 9.0 W (~6.8 h), YouTube 14.1 W with H.264 forced (~4.3 h, 16.7 W with VP9/AV1 in software), S3 lid closed ~0.65–0.9 W (~1–1.5 %/h, ~3–4 days). Details and method: [BATTERY.md](BATTERY.md) |
| Hibernate | ❌ | not set up (masked) |

## Graphics / displays

| Feature | State | Notes |
|---|---|---|
| Internal panel on Intel at boot | ✅ | rEFInd `spoof_osx_version` + `gpu-power-prefs=integrated` |
| External monitor hotplug (USB-C → Radeon) | ✅ | `mbp-dgpu-probe` wakes the Radeon on a new USB-C device |
| Monitor attached at power-on | ✅ | firmware then boots the Radeon; fixed with the VBT override (`mbp-dump-vbt`) and `DDI_A_4_LANES` (`mbp_gmux_igd`). Both screens lit |
| PRIME offload to the Radeon on the internal panel | ✅ | `DRI_PRIME=1` renders on radeonsi/Polaris11 (glxinfo), default is Intel. No game/benchmark run yet |
| Dynamic panel switching (gmux to Radeon) | ➖ | panel stays on Intel by design |

## USB-C / Thunderbolt

| Feature | State | Notes |
|---|---|---|
| All 4 ports, USB data | ✅ | |
| Hotplug while awake | ✅ | |
| Charging | ✅ | |
| Thunderbolt devices (TB3 docks, eGPU) | 🟡 | not tested, no device |

## Input

| Feature | State | Notes |
|---|---|---|
| Keyboard (applespi), ISO layout | ✅ | `applespi iso_layout=1` for ISO boards |
| Keyboard backlight | ✅ | GNOME slider + Touch Bar buttons |
| Touchpad, gestures | ✅ | libinput Apple SPI quirk |
| Palm rejection / disable-while-typing | 🟡 | enabled; no problems in daily typing, not fully tested |
| Touch Bar (function keys, media, brightness) | ✅ | t1bridge + patches; relit after S3, no T1 wake from S3 |
| Touch Bar on the login screen | ✅ | greeter added to the `t1bridge` group; uses the theme last set in the extension (greeter check pending) |
| Touch Bar settings (hide Esc, keyboard Escape) | ✅ | extension preferences; keyboard Escape via XKB options in `~/.config/xkb` (` key, ` ~ moved next to Left Shift on ISO; or Caps Lock) |
| Touch Bar extras: notifications, now playing, strip buttons, F1–F12 view, themes, icon sets | ✅ | optional, in the Touch Bar app; extension (`notifications.js`, `nowplaying.js`, `theme.js`, `icons.js`) + renderer scene `theme` (t1bridge patch, `theme.rs`). Checked on the hardware 2026-12-07: notifications (Discord), tap opens the app, strip layout. Notifications default to off. Fn row hides Esc too when Esc is hidden |
| Touch ID enrolment | ✅ | patched libfprint/fprintd |
| Touch ID for login / sudo / unlock | ✅ | `sudo` and unlock confirmed by hand. GNOME drops the finger method from the lock screen when the reader fails early after a wake; the Touch Bar extension restarts the prompt after resume (`fingerprint.js`), confirmed after a lid wake on GNOME 51. At the first login after boot the GDM greeter offers only the password (upstream GNOME 51: the greeter uses the fingerprint only for re-authentication). The T1 loads the Touch ID keybag at most ~68 times per power-on (then Touch ID fails until a full shutdown); the t1bridge patch now costs one load per fingerprint use and none per wake (was two per wake, budget gone after ~33 wakes) |

## Audio / camera / radios

| Feature | State | Notes |
|---|---|---|
| Speakers | ✅ | davidjo snd_hda_macbookpro (CS8409) + S3 amp re-init patch |
| Speakers after S3 | ✅ | |
| Headphone jack (auto switch) | ✅ | output follows the plug |
| Internal mic | ✅ | the driver sets the mic up only when recording starts; `mbp-audio-jackfix` (user service) reopens the input after a plug change during recording, otherwise it stays silent until the recording app is restarted |
| Headset mic (EarPods) | ✅ | snd_hda_macbookpro patches 0002 (stream on the headset converter) + 0003 (Mic Jack report, +32 dB gain); plug/unplug switches input both ways |
| Other people's AirPlay receivers listed as outputs | ➖ | Fedora's PipeWire default (`raop-discover`), harmless. To hide them: `~/.config/pipewire/pipewire.conf.d/10-no-airplay.conf` with `context.properties = { module.raop = false }` |
| HDMI/DP audio via the Radeon | 🟡 | device present, not tested |
| FaceTime camera | ✅ | t1bridge's `uvcvideo` streams H.264 only, which apps can't use. `mbp-camera` decodes it into a v4l2loopback "FaceTime HD Camera" only while an app streams (640x480@30, ~+2 W in use, 0 idle); raw node hidden from apps. Verified 30 fps via PipeWire and direct V4L2 (2026-12-07); Snapshot works (user, a bit choppy; browser/Discord not tried) |
| Wi-Fi 2.4 + 5 GHz (BCM43602) | ✅ | board NVRAM + `brcmfmac feature_disable=0x82000` |
| Wi-Fi after S3 | ✅ | |
| eduroam / WPA2-Enterprise | ✅ | `mbp-wifi-akmfix.service` drops the SHA256 AKMs the firmware cannot do (README: Wi-Fi: eduroam) |
| Bluetooth | 🟡 | adapter up, scanning works; pairing + audio not fully tested (no Bluetooth headphones yet). No `BCM.hcd` patch file, runs at default UART speed |

## Known problems / TODO

1. **Kernel 7.3.** All modules are DKMS packages now and build automatically for 7.3.7 (F44)
   and 7.3.8 (F45); not yet booted on 7.3.
2. **Pre-sleep takes ~15 s** (USB-C power-down per side: port disable, subtree removal, GO2SX,
   root-port runtime suspend). Opening the lid in that window now cancels the suspend (mbp-lid-guard),
   but you still wait for the hooks to finish plus their wake path (~25 s).
3. **`mbp_iecs` `pts`/`sleep` ops** mirror a private 6.19 struct (`tb_cfg_request`).
   Not used by the shipped scripts (only `4cc` is), but must be checked per kernel or removed.
4. **`mbp-d3cold-off.service`** disables d3cold on every PCI device; narrow it.
5. **Bluetooth firmware patch** (`brcm/BCM.hcd`) missing: extract from macOS or find a source.
6. **Hardcoded to MacBookPro13,3 PCI addresses** (00:01.1/00:01.2 TB, 01:00.0 Radeon).
   13,1/13,2 need checking (no Radeon; 13,1 has no T1).
