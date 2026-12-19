// Top bar status: power draw, CPU, and which GPU is in use, plus a menu with
// a system monitor (history graphs, fans, memory, battery health), per app
// sound, keep awake, quick actions (cleaning mode, Bluetooth off while
// asleep, clear clipboard, eject) and clipboard history.
//
// The panel shows the items switched on in the preferences, plus small icons
// while the microphone is muted or keep awake is on. Sensors live in
// sensors.js (sysfs only, never wakes a sleeping dedicated GPU).

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {Sensors} from './sensors.js';
import {History, Sparkline} from './graph.js';
import {SoundSection} from './sound.js';
import {KeepAwake, awakeIcon} from './awake.js';
import {QuickActions} from './quick.js';
import {ClipboardHistory} from './clipboard.js';
import {ExternalBrightness} from './displays.js';

const HISTORY = 60;   // samples per graph (2 min at the default 2 s)
const GRAPHS = {
    power: {max: null, color: [1.0, 0.75, 0.3]},
    cpu: {max: 100, color: [0.42, 0.67, 1.0]},
    temp: {max: 105, color: [1.0, 0.45, 0.4]},
};

const PANEL_ITEMS = ['power', 'cpu', 'temp', 'gpu'];
const DETAIL_ROWS = [
    ['power', 'Power'],
    ['battery', 'Battery'],
    ['cpu', 'CPU'],
    ['temp', 'CPU temperature'],
    ['fans', 'Fans'],
    ['memory', 'Memory'],
    ['igpu', 'Integrated GPU'],
    ['dgpu', 'Dedicated GPU'],
    ['health', 'Battery health'],
];
const SETTING_KEYS = [
    'show-power', 'show-battery-percent', 'show-cpu', 'show-cpu-temp',
    'show-gpu', 'show-gpu-load', 'gpu-only-when-discrete', 'highlight-discrete',
];

function percent(value) {
    return value === null || value === undefined ? '–' : `${Math.round(value)}%`;
}

function duration(minutes) {
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    return h ? `${h} h ${String(m).padStart(2, '0')} min` : `${m} min`;
}

export default class MbpStatusExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._sensors = new Sensors();
        this._reading = null;
        this._externalBrightness = new ExternalBrightness();

        this._button = new PanelMenu.Button(0.0, this.metadata.name, false);
        const box = new St.BoxLayout({style_class: 'mbp-status-box', y_align: Clutter.ActorAlign.CENTER});
        this._labels = {};
        for (const key of PANEL_ITEMS) {
            const label = new St.Label({style_class: 'mbp-status-item', y_align: Clutter.ActorAlign.CENTER});
            this._labels[key] = label;
            box.add_child(label);
        }
        this._micIcon = new St.Icon({
            icon_name: 'microphone-disabled-symbolic', style_class: 'system-status-icon mbp-status-mic', visible: false,
        });
        this._awakeIcon = new St.Icon({gicon: awakeIcon(true), style_class: 'system-status-icon', visible: false});
        box.add_child(this._micIcon);
        box.add_child(this._awakeIcon);
        this._button.add_child(box);

        const menu = this._button.menu;
        this._history = {};
        this._details = {};
        for (const [key, title] of DETAIL_ROWS) {
            const item = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
            item.add_child(new St.Label({text: title, x_expand: true, y_align: Clutter.ActorAlign.CENTER}));
            if (GRAPHS[key]) {
                this._history[key] = new History(HISTORY);
                const graph = new Sparkline({history: this._history[key], ...GRAPHS[key]});
                graph.y_align = Clutter.ActorAlign.CENTER;
                item.add_child(graph);
                this._history[key].graph = graph;
            }
            const value = new St.Label({style_class: 'mbp-status-detail-value', y_align: Clutter.ActorAlign.CENTER});
            item.add_child(value);
            this._details[key] = {item, value};
            menu.addMenuItem(item);
        }

        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._sound = new SoundSection(menu, muted => {
            this._micIcon.visible = muted && this._settings.get_boolean('show-mic-muted');
        });
        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._awake = new KeepAwake(menu, this._settings, () => {
            if (this._awakeIcon)
                this._awakeIcon.visible = this._awake?.active ?? false;
        });
        this._awakeIcon.visible = this._awake.active;
        this._clipboardHistory = new ClipboardHistory(menu, this._settings);
        this._quick = new QuickActions(menu, this._settings, this._clipboardHistory);
        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        menu.addAction('Settings', () => {
            // MacBook Tweaks when installed, else the Extensions app.
            const tweaks = Gio.DesktopAppInfo.new('t1linux-tweaks.desktop');
            if (tweaks)
                tweaks.launch([], null);
            else
                this.openPreferences();
        });
        menu.connectObject('open-state-changed', (_m, open) => {
            if (!open)
                return;
            this._sound.refresh();
            for (const h of Object.values(this._history))
                h.graph.queue_repaint();
        }, this);

        Main.panel.addToStatusArea(this.uuid, this._button, 0, 'right');

        this._settingsIds = SETTING_KEYS.map(key =>
            this._settings.connect(`changed::${key}`, () => this._render()));
        this._settingsIds.push(this._settings.connect('changed::interval', () => this._startTimer()));
        this._settingsIds.push(this._settings.connect('changed::show-mic-muted', () => {
            this._micIcon.visible = this._sound.micMuted && this._settings.get_boolean('show-mic-muted');
        }));

        this._update();
        this._startTimer();
    }

    disable() {
        this._stopTimer();
        this._externalBrightness?.destroy();
        this._externalBrightness = null;
        this._quick?.destroy();
        this._clipboardHistory?.destroy();
        this._awake?.destroy();
        this._sound?.destroy();
        this._quick = this._clipboardHistory = this._awake = this._sound = null;
        for (const id of this._settingsIds ?? [])
            this._settings.disconnect(id);
        this._settingsIds = null;
        this._button?.destroy();
        this._button = null;
        this._labels = null;
        this._details = null;
        this._history = null;
        this._micIcon = this._awakeIcon = null;
        this._sensors = null;
        this._settings = null;
        this._reading = null;
    }

    _startTimer() {
        this._stopTimer();
        const seconds = Math.max(1, this._settings.get_int('interval'));
        this._timer = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, seconds, () => {
            this._update();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopTimer() {
        if (this._timer)
            GLib.source_remove(this._timer);
        this._timer = 0;
    }

    _update() {
        try {
            this._reading = this._sensors.sample();
        } catch (e) {
            logError(e, 'mbp-status: reading sensors');
            return;
        }
        const r = this._reading;
        const power = r.power?.state === 'discharging' || r.power?.state === 'charging' ? r.power.watts : null;
        for (const [key, value] of [['power', power], ['cpu', r.cpu], ['temp', r.cpuTemp]]) {
            const h = this._history[key];
            h.push(value);
            if (this._button.menu.isOpen)
                h.graph.queue_repaint();
        }
        this._render();
    }

    _render() {
        const r = this._reading;
        if (!r || !this._labels)
            return;
        const s = this._settings;
        const discreteOn = r.dgpu?.active ?? false;

        this._setItem('power', s.get_boolean('show-power') && r.power,
            () => this._powerText(r.power, s.get_boolean('show-battery-percent')));
        this._setItem('cpu', s.get_boolean('show-cpu') && r.cpu !== undefined,
            () => `CPU ${percent(r.cpu)}`);
        this._setItem('temp', s.get_boolean('show-cpu-temp') && r.cpuTemp !== null,
            () => `${Math.round(r.cpuTemp)}°C`);

        const gpuVisible = s.get_boolean('show-gpu') && (r.igpu || r.dgpu) &&
            (discreteOn || !s.get_boolean('gpu-only-when-discrete'));
        this._setItem('gpu', gpuVisible, () => {
            const name = discreteOn ? 'dGPU' : 'iGPU';
            if (!s.get_boolean('show-gpu-load'))
                return name;
            const load = discreteOn ? r.dgpu.busy : r.igpu?.busy;
            return `${name} ${percent(load)}`;
        });
        const gpuLabel = this._labels.gpu;
        if (discreteOn && s.get_boolean('highlight-discrete'))
            gpuLabel.add_style_class_name('mbp-status-discrete');
        else
            gpuLabel.remove_style_class_name('mbp-status-discrete');

        // Keep something clickable when every item is switched off.
        if (!PANEL_ITEMS.some(key => this._labels[key].visible)) {
            this._labels.power.text = '…';
            this._labels.power.show();
        }

        this._renderDetails(r);
    }

    _setItem(key, visible, text) {
        const label = this._labels[key];
        label.visible = Boolean(visible);
        if (label.visible)
            label.text = text();
    }

    _powerText(power, withPercent) {
        const level = withPercent && power.capacity !== null ? `  ${power.capacity}%` : '';
        switch (power.state) {
        case 'discharging':
            return power.watts === null ? `… W${level}` : `${power.watts.toFixed(1)} W${level}`;
        case 'charging':
            return power.watts && power.watts > 0.5
                ? `⚡ +${power.watts.toFixed(0)} W${level}`
                : `⚡${level}`;
        default:
            return `⚡${level}`;
        }
    }

    _renderDetails(r) {
        const d = this._details;
        const p = r.power;
        const show = (key, text) => {
            d[key].item.visible = text !== null;
            if (text !== null)
                d[key].value.text = text;
        };

        if (!p) {
            show('power', null);
            show('battery', null);
        } else {
            let power;
            if (p.state === 'discharging')
                power = p.watts === null ? 'measuring…' : `${p.watts.toFixed(1)} W from battery`;
            else if (p.state === 'charging')
                power = p.watts ? `charging at ${p.watts.toFixed(1)} W` : 'charging';
            else
                power = 'on charger (draw not measurable)';
            show('power', power);
            let battery = p.capacity === null ? '–' : `${p.capacity}%`;
            if (p.minutesLeft)
                battery += ` · ${duration(p.minutesLeft)} left`;
            show('battery', battery);
        }

        show('cpu', r.cpu === undefined ? null : percent(r.cpu));
        show('temp', r.cpuTemp === null ? null : `${r.cpuTemp.toFixed(0)}°C`);

        if (!r.igpu) {
            show('igpu', null);
        } else {
            const mhz = r.igpu.mhz ? ` · ${r.igpu.mhz} MHz` : '';
            show('igpu', `${percent(r.igpu.busy)} busy${mhz}`);
        }

        show('fans', r.fans?.length
            ? r.fans.map(f => `${Math.round(f.rpm)}`).join(' / ') + ' rpm'
            : null);
        const gb = bytes => (bytes / 1024 ** 3).toFixed(1);
        show('memory', r.memory
            ? `${gb(r.memory.used)} / ${gb(r.memory.total)} GB` +
              (r.memory.swapUsed > 64 * 1024 ** 2 ? ` · swap ${gb(r.memory.swapUsed)} GB` : '')
            : null);
        show('health', r.health && r.health.percent !== null
            ? `${Math.round(r.health.percent)}%` + (r.health.cycles !== null ? ` · ${r.health.cycles} cycles` : '')
            : null);

        if (!r.dgpu)
            show('dgpu', null);
        else if (r.dgpu.active)
            show('dgpu', r.dgpu.busy === null ? 'awake' : `awake · ${percent(r.dgpu.busy)} busy`);
        else
            show('dgpu', 'asleep');
    }
}
