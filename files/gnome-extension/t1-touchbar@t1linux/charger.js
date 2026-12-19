// Charger flash: plugging in the charger shows the battery icon and charge
// level in the app region for a few seconds (and wakes a dimmed Touch Bar).
// The trigger is UPower's OnBattery flag (follows the adapter): near full the
// battery state stays "fully-charged" across plug/unplug, so it can't be used.
// Level and icon come from UPower's display device, the same one the top bar uses.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const FLASH_MS = 3000;


const DisplayDeviceIface = `
<node>
  <interface name="org.freedesktop.UPower.Device">
    <property name="State" type="u" access="read"/>
    <property name="Percentage" type="d" access="read"/>
    <property name="IconName" type="s" access="read"/>
    <property name="IsPresent" type="b" access="read"/>
  </interface>
</node>`;

const DisplayDeviceProxy = Gio.DBusProxy.makeProxyWrapper(DisplayDeviceIface);

const UPowerIface = `
<node>
  <interface name="org.freedesktop.UPower">
    <property name="OnBattery" type="b" access="read"/>
  </interface>
</node>`;

const UPowerProxy = Gio.DBusProxy.makeProxyWrapper(UPowerIface);

export class ChargerFlash {
    constructor(onChange) {
        this._onChange = onChange;
        this._proxy = null;
        this._upower = null;
        this._wasOnAc = null;
        this._timeoutId = 0;
        this.flash = null;       // {percent, state, iconName} while shown
        this.wakePending = false;
    }

    start() {
        this._cancellable = new Gio.Cancellable();
        new DisplayDeviceProxy(Gio.DBus.system, 'org.freedesktop.UPower',
            '/org/freedesktop/UPower/devices/DisplayDevice',
            (proxy, error) => {
                if (error) {
                    if (!error.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        log(`t1-touchbar: no UPower display device: ${error.message}`);
                    return;
                }
                this._proxy = proxy;
                proxy.connectObject('g-properties-changed', () => this._update(), this);
            }, this._cancellable);
        new UPowerProxy(Gio.DBus.system, 'org.freedesktop.UPower',
            '/org/freedesktop/UPower',
            (proxy, error) => {
                if (error) {
                    if (!error.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        log(`t1-touchbar: no UPower: ${error.message}`);
                    return;
                }
                this._upower = proxy;
                this._wasOnAc = !proxy.OnBattery;
                proxy.connectObject('g-properties-changed', () => this._update(), this);
            }, this._cancellable);
    }

    stop() {
        this._cancellable?.cancel();
        this._proxy?.disconnectObject(this);
        this._proxy = null;
        this._upower?.disconnectObject(this);
        this._upower = null;
        this._clear();
    }

    _update() {
        const p = this._proxy;
        if (!p?.IsPresent || !this._upower)
            return;
        const ac = !this._upower.OnBattery;
        const plugged = ac && this._wasOnAc === false;
        const unplugged = !ac && this._wasOnAc;
        this._wasOnAc = ac;
        if (plugged) {
            this._show();
        } else if (unplugged && this.flash) {
            this._clear();
            this._onChange();
        } else if (this.flash) {
            // Keep the percentage/icon current while the flash is up.
            this.flash = this._snapshot();
            this._onChange();
        }
    }

    _snapshot() {
        const p = this._proxy;
        return {
            percent: Math.round(p.Percentage),
            state: p.State,
            iconName: p.IconName || 'battery-good-charging-symbolic',
        };
    }

    _show() {
        if (this._timeoutId)
            GLib.source_remove(this._timeoutId);
        this.flash = this._snapshot();
        this.wakePending = true;
        this._timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, FLASH_MS, () => {
            this._timeoutId = 0;
            this.flash = null;
            this._onChange();
            return GLib.SOURCE_REMOVE;
        });
        this._onChange();
    }

    _clear() {
        if (this._timeoutId) {
            GLib.source_remove(this._timeoutId);
            this._timeoutId = 0;
        }
        this.flash = null;
        this.wakePending = false;
    }
}
