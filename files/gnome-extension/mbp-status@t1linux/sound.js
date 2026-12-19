// Sound section: microphone mute, and per app volume and output.
//
// Volume and mute go through GNOME's own mixer (Gvc), like the Quick
// Settings sliders. Moving one app to another output is not in Gvc: it sets
// PipeWire's "target.object" metadata on the app's stream (pw-metadata),
// which WirePlumber follows; "Default" removes it again. GNOME's stream index
// is PipeWire's object.serial, so the node id is looked up with pw-dump.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Gvc from 'gi://Gvc';

import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as Volume from 'resource:///org/gnome/shell/ui/status/volume.js';
import {Slider} from 'resource:///org/gnome/shell/ui/slider.js';

function run(argv) {
    return new Promise((resolve, reject) => {
        try {
            const proc = Gio.Subprocess.new(argv,
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
            proc.communicate_utf8_async(null, null, (p, res) => {
                try {
                    const [, out] = p.communicate_utf8_finish(res);
                    resolve(out ?? '');
                } catch (e) {
                    reject(e);
                }
            });
        } catch (e) {
            reject(e);
        }
    });
}

async function nodeIdForSerial(serial) {
    const dump = JSON.parse(await run(['pw-dump', 'Node']));
    const node = dump.find(o => String(o.info?.props?.['object.serial']) === String(serial));
    return node?.id ?? null;
}

export class SoundSection {
    // onMicChange(muted) lets the panel show a muted microphone.
    constructor(menu, onMicChange) {
        this._onMicChange = onMicChange;
        this._control = Volume.getMixerControl();
        this._targets = new Map();   // stream index -> sink name chosen here
        this._section = new PopupMenu.PopupMenuSection();
        menu.addMenuItem(this._section);

        this._micItem = new PopupMenu.PopupSwitchMenuItem('Microphone muted', false);
        this._micItem.connect('toggled', (_i, state) => {
            const source = this._control.get_default_source();
            source?.change_is_muted(state);
        });
        this._section.addMenuItem(this._micItem);

        this._apps = new PopupMenu.PopupMenuSection();
        this._section.addMenuItem(this._apps);

        this._control.connectObject(
            'default-source-changed', () => this._bindSource(),
            'state-changed', () => {
                this._bindSource();
                this.refresh();
            },
            'stream-added', () => this.refresh(),
            'stream-removed', () => this.refresh(),
            this);
        this._bindSource();
    }

    destroy() {
        this._control.disconnectObject(this);
        this._source?.disconnectObject(this);
        this._section.destroy();
    }

    get micMuted() {
        return this._source?.is_muted ?? false;
    }

    toggleMic() {
        this._source?.change_is_muted(!this.micMuted);
    }

    _bindSource() {
        this._source?.disconnectObject(this);
        this._source = this._control.get_default_source();
        this._source?.connectObject('notify::is-muted', () => this._micChanged(), this);
        this._micChanged();
    }

    _micChanged() {
        this._micItem.setToggleState(this.micMuted);
        this._micItem.sensitive = !!this._source;
        this._onMicChange(this.micMuted);
    }

    // Rebuilt when the menu opens and when apps start/stop playing.
    refresh() {
        if (this._refreshId)
            return;
        this._refreshId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._refreshId = 0;
            this._rebuild();
            return GLib.SOURCE_REMOVE;
        });
    }

    _rebuild() {
        this._apps.removeAll();
        if (this._control.get_state() !== Gvc.MixerControlState.READY)
            return;
        const streams = this._control.get_sink_inputs().filter(s => !s.is_event_stream);
        const header = new PopupMenu.PopupMenuItem(streams.length ? 'App volume' : 'No apps playing sound',
            {reactive: false, can_focus: false});
        header.label.add_style_class_name('mbp-status-heading');
        this._apps.addMenuItem(header);
        const max = this._control.get_vol_max_norm();
        for (const stream of streams)
            this._apps.addMenuItem(this._appItem(stream, max));
    }

    _appItem(stream, max) {
        const item = new PopupMenu.PopupBaseMenuItem({activate: false, style_class: 'mbp-status-app'});
        const box = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
        const top = new St.BoxLayout({x_expand: true});
        const icon = new St.Icon({
            icon_name: stream.get_icon_name() || 'audio-x-generic-symbolic',
            icon_size: 16, style_class: 'mbp-status-app-icon',
        });
        top.add_child(icon);
        top.add_child(new St.Label({
            text: stream.get_description() || stream.get_name() || 'App',
            x_expand: true, y_align: Clutter.ActorAlign.CENTER,
        }));
        const output = new St.Button({
            style_class: 'mbp-status-output button', can_focus: true,
            label: this._outputLabel(stream),
        });
        output.connect('clicked', () => this._cycleOutput(stream, output));
        top.add_child(output);
        box.add_child(top);

        const row = new St.BoxLayout({x_expand: true});
        const mute = new St.Button({
            style_class: 'mbp-status-mute',
            child: new St.Icon({icon_size: 16}),
        });
        const slider = new Slider(stream.is_muted ? 0 : stream.volume / max);
        slider.x_expand = true;
        const syncMute = () => {
            mute.child.icon_name = stream.is_muted
                ? 'audio-volume-muted-symbolic' : 'audio-volume-high-symbolic';
        };
        syncMute();
        mute.connect('clicked', () => {
            stream.change_is_muted(!stream.is_muted);
        });
        slider.connect('notify::value', () => {
            const volume = Math.round(slider.value * max);
            stream.volume = volume;
            stream.push_volume();
            if (stream.is_muted && volume > 0)
                stream.change_is_muted(false);
        });
        stream.connectObject('notify::is-muted', syncMute, item);
        row.add_child(mute);
        row.add_child(slider);
        box.add_child(row);
        item.add_child(box);
        return item;
    }

    _sinks() {
        return this._control.get_sinks();
    }

    _outputLabel(stream) {
        const name = this._targets.get(stream.get_index());
        const sink = name && this._sinks().find(s => s.get_name() === name);
        return `→ ${sink ? shorten(sink.get_description()) : 'Default'}`;
    }

    // Default -> each output in turn -> Default.
    async _cycleOutput(stream, button) {
        const sinks = this._sinks();
        const index = stream.get_index();
        const current = this._targets.get(index);
        const position = sinks.findIndex(s => s.get_name() === current);
        const next = position + 1 < sinks.length ? sinks[position + 1] : null;
        try {
            const id = await nodeIdForSerial(index);
            if (id === null)
                return;
            if (next)
                await run(['pw-metadata', String(id), 'target.object', next.get_name()]);
            else
                await run(['pw-metadata', '-d', String(id), 'target.object']);
            if (next)
                this._targets.set(index, next.get_name());
            else
                this._targets.delete(index);
            button.label = this._outputLabel(stream);
        } catch (e) {
            logError(e, 'mbp-status: moving app output');
        }
    }
}

function shorten(text) {
    const t = (text ?? '').replace(/ (Analog|Digital) Stereo.*$/, '').replace(/\s*\[.*\]/, '');
    return t.length > 22 ? `${t.slice(0, 21)}…` : t;
}
