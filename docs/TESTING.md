# Manual test checklist

Run `sudo tools/mbp-check --power` first; it covers everything that needs no hands.
These are the things it can't check. Note the date and the result next to each one.

## Sleep

- [ ] Lid close on battery, nothing plugged in, wait 1 min, open: desktop back, Wi-Fi back
- [ ] Lid close on charger with a USB-C hub/Ethernet/stick attached: devices back after wake
- [ ] Lid close with an external monitor attached and then unplugged while closed → sleeps
- [ ] Lid closed on the charger for 30+ min: stays asleep (no wake-ups in `journalctl -b | grep "PM: suspend"`)
- [x] Open the lid within 5 s of closing it: suspend is cancelled (mbp-lid-guard), verified 2026-12-06
- [ ] Overnight sleep on battery: % lost

## Displays

- [ ] Plug in a USB-C monitor while awake: lit within a few seconds
- [ ] Boot with the monitor attached: both screens lit
- [ ] `DRI_PRIME=1 glxgears` (or a game) runs on the Radeon; the Radeon goes back to suspended afterwards
      (`cat /sys/bus/pci/devices/0000:01:00.0/power/runtime_status`)

## Input

- [ ] Type a paragraph with palms resting on the touchpad: no cursor jumps or clicks
- [ ] Touch Bar: Esc, F-keys with fn, brightness, volume, media
- [ ] Touch Bar after sleep: lit and responding
- [ ] Keyboard backlight keys

## Touch ID

- [ ] `sudo -k; sudo true` asks for a finger and accepts it
- [ ] Lock screen (Super+L), unlock with a finger
- [ ] Both of the above right after waking from sleep
- [ ] Login at the GDM greeter

## Audio / camera / Bluetooth

- [ ] Speakers (also after sleep)
- [ ] Headphones in: output switches; out: switches back
- [ ] Internal mic records (GNOME Settings → Sound input level)
- [ ] Touch Bar settings: hide Esc (strip uses the whole bar, Fn still shows Esc), ` key or Caps Lock types Escape, ` ~ next to Left Shift
- [ ] Headset mic: with Sound settings open, plug in EarPods; after ~4 s the input level follows the headset mic, and after unplugging it follows the internal mic again
- [ ] Camera in a browser (e.g. a video call test page) and in GNOME Snapshot
- [ ] Bluetooth: pair a phone/mouse; Bluetooth headphones play audio
- [ ] HDMI/DP audio on an external monitor
