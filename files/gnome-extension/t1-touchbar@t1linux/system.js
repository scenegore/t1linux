// System controls the Touch Bar drives, always through GNOME itself so the
// desktop stays the single source of truth (auto-brightness, OSD, mixer).

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Volume from 'resource:///org/gnome/shell/ui/status/volume.js';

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
        this._brightness = Main.brightnessManager?.globalScale ?? null;
        this._brightness?.connectObject('notify::value', () => this._onChange(), this);
    }

    destroy() {
        this._mixer.disconnectObject(this);
        this._stream?.disconnectObject(this);
        this._brightness?.disconnectObject(this);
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
}

// Minimal MPRIS: pick the playing player, else the first one.
export class MediaControls {
    _players() {
        try {
            const [names] = Gio.DBus.session.call_sync(
                'org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus',
                'ListNames', null, null, Gio.DBusCallFlags.NONE, 500, null).deepUnpack();
            return names.filter(name => name.startsWith('org.mpris.MediaPlayer2.'));
        } catch (e) {
            return [];
        }
    }

    _target() {
        const players = this._players();
        for (const name of players) {
            try {
                const [status] = Gio.DBus.session.call_sync(
                    name, '/org/mpris/MediaPlayer2', 'org.freedesktop.DBus.Properties', 'Get',
                    new GLib.Variant('(ss)', ['org.mpris.MediaPlayer2.Player', 'PlaybackStatus']),
                    null, Gio.DBusCallFlags.NONE, 300, null).deepUnpack();
                if (status.deepUnpack() === 'Playing')
                    return name;
            } catch (e) {
                // Player went away or does not answer; try the next one.
            }
        }
        return players[0] ?? null;
    }

    call(method) {
        const target = this._target();
        if (!target)
            return;
        Gio.DBus.session.call(target, '/org/mpris/MediaPlayer2',
            'org.mpris.MediaPlayer2.Player', method, null, null,
            Gio.DBusCallFlags.NONE, 1000, null, null);
    }
}
