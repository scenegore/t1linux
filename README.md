# t1linux

Making Linux feel at home on the T1-era Touch Bar MacBook Pros: real S3 sleep with USB-C
devices left plugged in, the Radeon off when idle but there for external screens and PRIME,
Touch Bar, Touch ID, audio, Wi-Fi, and battery life that doesn't embarrass anyone.

> **Only the 2016 15" (MacBookPro13,3) has been worked on so far.** Everything here runs on
> one reference machine (Fedora 44, kernel 6.19.10), and the installer hasn't been run on a
> clean install yet. The other T1 models (13,2, 14,2, 14,3) are the goal, not the reality. See
> [docs/STATUS.md](docs/STATUS.md) for what works, what doesn't, and what still needs testing.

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
| `mbp_dgpu_pm` | fixes a DRM open race during Radeon resume (would kill the external screen for the session) and lets a runtime-suspended Radeon stay suspended through S3 |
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
