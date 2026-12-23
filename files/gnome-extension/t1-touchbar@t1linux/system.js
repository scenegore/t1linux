// System controls the Touch Bar drives, always through GNOME itself so the
// desktop stays the single source of truth (auto-brightness, OSD, mixer).

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Volume from 'resource:///org/gnome/shell/ui/status/volume.js';
import Shell from 'gi://Shell';

const VOLUME_STEP = 0.06;

export class SystemControls {
    constructor(onChange) {
        this._onChange = onChange;
        this._stream = null;
        this._mixer = Volume.getMixerControl();
        this._mixer.connectObject(
            'default-sink-changed', () => this._bindSink(),
            'state-changed', () => this._bindSink(),
            this);
        this._bindSink();
        this._brightness = null;
        Main.brightnessManager?.connectObject('changed', () => this._bindBrightness(), this);
        this._bindBrightness();
        this._notifications = new Gio.Settings({schema_id: 'org.gnome.desktop.notifications'});
        this._notifications.connectObject('changed::show-banners', () => this._onChange(), this);
        try {
            this._color = new Gio.Settings({schema_id: 'org.gnome.settings-daemon.plugins.color'});
            this._color.connectObject('changed::night-light-enabled', () => this._onChange(), this);
        } catch (e) {
            this._color = null;
        }
        this._mixer.connectObject('default-source-changed', () => this._bindSource(), this);
        this._bindSource();
    }

    _bindSource() {
        this._source?.disconnectObject(this);
        this._source = this._mixer.get_default_source();
        this._source?.connectObject('notify::is-muted', () => this._onChange(), this);
        this._onChange();
    }

    destroy() {
        this._notifications.disconnectObject(this);
        this._color?.disconnectObject(this);
        this._source?.disconnectObject(this);
        this._source = null;
        this._mixer.disconnectObject(this);
        this._stream?.disconnectObject(this);
        Main.brightnessManager?.disconnectObject(this);
        this._brightness?.disconnectObject(this);
        this._brightness = null;
        this._stream = null;
    }

    _bindSink() {
        this._stream?.disconnectObject(this);
        this._stream = this._mixer.get_default_sink();
        this._stream?.connectObject(
            'notify::volume', () => this._onChange(),
            'notify::is-muted', () => this._onChange(),
            this);
        this._onChange();
    }

    // ---- brightness (0..1, GNOME's own scale: a bias under auto-brightness)

    // GNOME drops the scale while the built-in panel is off (external displays
    // only) and makes a new one when it comes back.
    _bindBrightness() {
        const scale = Main.brightnessManager?.globalScale ?? null;
        if (scale === this._brightness)
            return;
        this._brightness?.disconnectObject(this);
        this._brightness = scale;
        this._brightness?.connectObject('notify::value', () => this._onChange(), this);
        this._onChange();
    }

    get hasBrightness() {
        return this._brightness !== null;
    }

    get brightness() {
        return this._brightness?.value ?? 0;
    }

    set brightness(value) {
        if (this._brightness)
            this._brightness.value = Math.clamp(value, 0, 1);
    }

    stepBrightness(up) {
        if (!this._brightness)
            return;
        if (up)
            this._brightness.stepUp();
        else
            this._brightness.stepDown();
    }

    // ---- volume (0..1 of the normal maximum)

    get hasVolume() {
        return this._stream !== null;
    }

    get volume() {
        if (!this._stream)
            return 0;
        return Math.clamp(this._stream.volume / this._mixer.get_vol_max_norm(), 0, 1);
    }

    get muted() {
        return this._stream?.is_muted ?? false;
    }

    setVolume(value, {osd = false} = {}) {
        if (!this._stream)
            return;
        value = Math.clamp(value, 0, 1);
        this._stream.volume = value * this._mixer.get_vol_max_norm();
        if (this._stream.is_muted && value > 0)
            this._stream.change_is_muted(false);
        this._stream.push_volume();
        if (osd)
            this._showVolumeOsd();
    }

    stepVolume(up) {
        this.setVolume(this.volume + (up ? VOLUME_STEP : -VOLUME_STEP), {osd: true});
    }

    toggleMute() {
        if (!this._stream)
            return;
        this._stream.change_is_muted(!this._stream.is_muted);
        this._showVolumeOsd();
    }

    volumeIconName() {
        const volume = this.volume;
        if (this.muted || volume <= 0)
            return 'audio-volume-muted-symbolic';
        if (volume < 1 / 3)
            return 'audio-volume-low-symbolic';
        if (volume < 2 / 3)
            return 'audio-volume-medium-symbolic';
        return 'audio-volume-high-symbolic';
    }

    // The renderer's speaker glyph for the current level (macOS style).
    volumeSymbol() {
        const volume = this.volume;
        if (this.muted || volume <= 0)
            return 'speaker-0';
        if (volume < 1 / 3)
            return 'speaker-1';
        if (volume < 2 / 3)
            return 'speaker-2';
        return 'speaker-3';
    }

    _showVolumeOsd() {
        const level = this.muted ? 0 : this.volume;
        const icon = Gio.ThemedIcon.new(this.volumeIconName());
        Main.osdWindowManager.showAll(icon, null, level, 1);
    }

    // ---- keyboard backlight (gsd-power steps it and shows its own OSD)

    stepKeyboard(up) {
        Gio.DBus.session.call(
            'org.gnome.SettingsDaemon.Power', '/org/gnome/SettingsDaemon/Power',
            'org.gnome.SettingsDaemon.Power.Keyboard', up ? 'StepUp' : 'StepDown',
            null, null, Gio.DBusCallFlags.NONE, 1000, null, null);
    }

    // ---- desktop

    toggleOverview() {
        Main.overview.toggle();
    }

    showApps() {
        if (Main.overview.visible && Main.overview.dash.showAppsButton.checked)
            Main.overview.hide();
        else
            Main.overview.showApps();
    }

    screenshot() {
        Main.screenshotUI?.open().catch(e => logError(e, 't1-touchbar: screenshot UI'));
    }

    lockScreen() {
        Main.screenShield?.lock(true);
    }

    openSettings() {
        Shell.AppSystem.get_default().lookup_app('org.gnome.Settings.desktop')?.activate();
    }

    // ---- toggles (GNOME settings are the state; the strip shows them lit)

    get doNotDisturb() {
        return !this._notifications.get_boolean('show-banners');
    }

    toggleDoNotDisturb() {
        this._notifications.set_boolean('show-banners', this.doNotDisturb);
    }

    get nightLight() {
        return this._color?.get_boolean('night-light-enabled') ?? false;
    }

    toggleNightLight() {
        this._color?.set_boolean('night-light-enabled', !this.nightLight);
    }

    get micMuted() {
        return this._mixer.get_default_source()?.is_muted ?? false;
    }

    toggleMic() {
        const source = this._mixer.get_default_source();
        if (!source)
            return;
        source.change_is_muted(!source.is_muted);
        const icon = Gio.ThemedIcon.new(source.is_muted
            ? 'microphone-sensitivity-muted-symbolic' : 'audio-input-microphone-symbolic');
        Main.osdWindowManager.showAll(icon, null, null, null);
    }
}
