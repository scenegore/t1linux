// Quick actions: cleaning mode, Bluetooth off while asleep, clear the
// clipboard, eject removable drives.
//
// Cleaning mode is mbp-clean-mode.service (t1linux); the Touch Bar extension
// notices it starting and shows the notice and the hold-to-finish button.
// Bluetooth: before sleep GNOME's Bluetooth airplane mode is switched on
// (holding a logind delay lock so it happens before suspend) and after wake
// switched back off, only if it was on before and this turned it off.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

const CLEAN_UNIT = 'mbp-clean-mode.service';

const RfkillIface = `
<node><interface name="org.gnome.SettingsDaemon.Rfkill">
  <property name="BluetoothAirplaneMode" type="b" access="readwrite"/>
  <property name="BluetoothHasAirplaneMode" type="b" access="read"/>
</interface></node>`;
const RfkillProxy = Gio.DBusProxy.makeProxyWrapper(RfkillIface);

export class QuickActions {
    constructor(menu, settings, clipboard) {
        this._settings = settings;
        this._clipboard = clipboard;
        this._sleepFd = -1;
        this._btWasOn = false;

        this._sub = new PopupMenu.PopupSubMenuMenuItem('Quick actions', true);
        this._sub.icon.icon_name = 'view-grid-symbolic';
        menu.addMenuItem(this._sub);

        this._cleanItem = this._sub.menu.addAction('Cleaning mode (keyboard + trackpad off)',
            () => this._startCleaning(), 'edit-clear-all-symbolic');
        this._cleanItem.visible = GLib.file_test(`/etc/systemd/system/${CLEAN_UNIT}`, GLib.FileTest.EXISTS);
        this._sub.menu.addAction('Clear clipboard', () => this._clearClipboard(), 'edit-clear-symbolic');

        this._btItem = new PopupMenu.PopupSwitchMenuItem('Bluetooth off while asleep',
            settings.get_boolean('bluetooth-off-on-sleep'));
        this._btItem.connect('toggled', (_i, state) => settings.set_boolean('bluetooth-off-on-sleep', state));
        this._sub.menu.addMenuItem(this._btItem);
        settings.connectObject('changed::bluetooth-off-on-sleep', () => this._syncSleep(), this);

        this._drives = new PopupMenu.PopupMenuSection();
        this._sub.menu.addMenuItem(this._drives);
        this._monitor = Gio.VolumeMonitor.get();
        this._monitor.connectObject('mount-added', () => this._rebuildDrives(),
            'mount-removed', () => this._rebuildDrives(), this);
        this._rebuildDrives();

        new RfkillProxy(Gio.DBus.session, 'org.gnome.SettingsDaemon.Rfkill',
            '/org/gnome/SettingsDaemon/Rfkill', (proxy, error) => {
                if (!error)
                    this._rfkill = proxy;
            });
        this._sleepSignal = Gio.DBus.system.signal_subscribe('org.freedesktop.login1',
            'org.freedesktop.login1.Manager', 'PrepareForSleep', '/org/freedesktop/login1',
            null, Gio.DBusSignalFlags.NONE, (_c, _s, _p, _i, _n, params) => {
                const [going] = params.deepUnpack();
                this._onSleep(going);
            });
        this._syncSleep();
    }

    destroy() {
        Gio.DBus.system.signal_unsubscribe(this._sleepSignal);
        this._settings.disconnectObject(this);
        this._monitor.disconnectObject(this);
        this._releaseSleepLock();
        this._sub.destroy();
    }

    _startCleaning() {
        Gio.DBus.system.call('org.freedesktop.systemd1', '/org/freedesktop/systemd1',
            'org.freedesktop.systemd1.Manager', 'StartUnit',
            new GLib.Variant('(ss)', [CLEAN_UNIT, 'replace']), null,
            Gio.DBusCallFlags.NONE, 5000, null, (conn, res) => {
                try {
                    conn.call_finish(res);
                } catch (e) {
                    Main.notify('Cleaning mode', `Could not start: ${e.message}`);
                }
            });
    }

    _clearClipboard() {
        const cb = St.Clipboard.get_default();
        cb.set_text(St.ClipboardType.CLIPBOARD, '');
        cb.set_text(St.ClipboardType.PRIMARY, '');
        this._clipboard?.clearUnpinned();
        try {
            Main.osdWindowManager.showAll(Gio.ThemedIcon.new('edit-clear-symbolic'), 'Clipboard cleared', null, null);
        } catch (e) {
            Main.notify('Clipboard cleared', '');
        }
    }

    // ---- drives

    _rebuildDrives() {
        this._drives.removeAll();
        const mounts = this._monitor.get_mounts().filter(m =>
            !m.is_shadowed() && (m.can_eject() || m.can_unmount()) &&
            (m.get_root().get_path() ?? '').match(/^\/(run\/)?media\//));
        for (const mount of mounts) {
            const label = `Eject ${mount.get_name()}`;
            this._drives.addAction(label, () => this._eject(mount), 'media-eject-symbolic');
        }
    }

    _eject(mount) {
        const done = (m, res) => {
            try {
                if (mount.can_eject())
                    m.eject_with_operation_finish(res);
                else
                    m.unmount_with_operation_finish(res);
                Main.notify('Safe to remove', mount.get_name());
            } catch (e) {
                Main.notify(`Could not eject ${mount.get_name()}`, e.message);
            }
        };
        if (mount.can_eject())
            mount.eject_with_operation(Gio.MountUnmountFlags.NONE, null, null, done);
        else
            mount.unmount_with_operation(Gio.MountUnmountFlags.NONE, null, null, done);
    }

    // ---- Bluetooth around sleep

    _syncSleep() {
        this._btItem.setToggleState(this._settings.get_boolean('bluetooth-off-on-sleep'));
        if (this._settings.get_boolean('bluetooth-off-on-sleep'))
            this._takeSleepLock();
        else
            this._releaseSleepLock();
    }

    _takeSleepLock() {
        if (this._sleepFd >= 0 || this._taking)
            return;
        this._taking = true;
        Gio.DBus.system.call_with_unix_fd_list('org.freedesktop.login1', '/org/freedesktop/login1',
            'org.freedesktop.login1.Manager', 'Inhibit',
            new GLib.Variant('(ssss)', ['sleep', 'MBP Status', 'Bluetooth off while asleep', 'delay']),
            new GLib.VariantType('(h)'), Gio.DBusCallFlags.NONE, -1, null, null, (conn, res) => {
                this._taking = false;
                try {
                    const [, fdList] = conn.call_with_unix_fd_list_finish(res);
                    const fd = fdList.steal_fds()[0];
                    if (this._settings.get_boolean('bluetooth-off-on-sleep'))
                        this._sleepFd = fd;
                    else
                        GLib.close(fd);
                } catch (e) {
                    logError(e, 'mbp-status: sleep delay lock');
                }
            });
    }

    _releaseSleepLock() {
        if (this._sleepFd < 0)
            return;
        try {
            GLib.close(this._sleepFd);
        } catch (e) {
            // already closed
        }
        this._sleepFd = -1;
    }

    _onSleep(going) {
        const rf = this._rfkill;
        if (going) {
            if (!this._settings.get_boolean('bluetooth-off-on-sleep') || !rf?.BluetoothHasAirplaneMode) {
                this._releaseSleepLock();
                return;
            }
            this._btWasOn = !rf.BluetoothAirplaneMode;
            if (this._btWasOn)
                rf.BluetoothAirplaneMode = true;
            // Give the setting a moment to reach the adapter, then let sleep go on.
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => {
                this._releaseSleepLock();
                return GLib.SOURCE_REMOVE;
            });
        } else {
            if (this._btWasOn && rf)
                rf.BluetoothAirplaneMode = false;
            this._btWasOn = false;
            this._syncSleep();
        }
    }
}
