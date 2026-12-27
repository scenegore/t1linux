# MBP Care

Tests Fedora updates against the custom drivers before installing them, repairs the setup, and can go back.
No AI and no account needed. Open **MBP Care** from the app grid, or use `sudo mbp-care --help`.

## Normal use
1. **Check for Updates**: downloads the updates and builds every driver for a new kernel in an isolated copy. It also lists
   Flatpak updates. Installs nothing.
2. **Install Updates**: updates Flatpak apps (system-wide and your own), makes a restore point, installs, repairs, checks. Closing the window does not stop it.
3. Restart if asked. A new kernel gets **one trial start** and becomes the default only after it passes the
   check that runs two minutes after start-up.

Updates installed by the Software app get the same start-up check, repair and kernel trial. They get no test
beforehand and no restore point, so MBP Care is the better place to update.

## If something goes wrong
- **The new kernel hangs:** hold the power button for 10 seconds, start again. The old kernel starts by itself.
- **The desktop starts but something broke:** *Check and Repair*. If that does not help, *Go Back*, then restart.
- **The desktop does not start:** in the GRUB menu choose *Rescue: before the update of ...*. (GRUB shows its menu by
  itself after a failed start; otherwise tap Esc while starting.) Then open MBP Care, *Go Back*, restart.
- **MBP Care cannot fix it:** menu, *Copy Report*, and give it to a person, forum or any chatbot.

## What it cannot do
- Write new driver code. If a kernel changes too much, it is held back and you stay on the working one. That is fine
  for a while, but a held kernel also means no kernel security fixes. Look for newer versions of the
  driver named in the report: snd_hda_macbookpro (github.com/davidjo), v4l2loopback (github.com/umlaeute), t1bridge.
- Prove that a new version behaves well. It tests that drivers build and load and that hardware shows up, not
  sleep, picture quality or battery life.
- Upgrade to the next Fedora version. *Test Next Fedora Version* tells you whether to; the Software app does it.
- Undo updates of Flatpak apps installed only for you: *Go Back* leaves your home folder alone.

## After changing the setup on purpose
Menu, *Save Current Setup*, while everything works. Otherwise removed files come back after the next update.

## Where things are
Engine `/usr/local/bin/mbp-care`, window `mbp-care-gui`, saved setup `/var/lib/mbp-care/golden`,
update log `/var/log/mbp-care-update.log`, restore points in the btrfs top level under `mbp-care-snapshots`
(the last 3; a `replaced_*` copy from going back stays until deleted by hand).
Install or remove: `files/care/install-care.sh [--remove]`.
