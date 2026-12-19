// Preferences ("Touch Bar" in the app grid): Escape, layout, appearance and
// notifications. Every change applies to the Touch Bar at once.
//
// The extension applies the keyboard options too (keyboard.js), so they
// hold even when this window is never opened.

import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {applyKeyboard} from './keyboard.js';
import {listIconThemes} from './iconthemes.js';
import {THEMES} from './theme.js';
import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

const ESCAPE_CHOICES = [
    ['none', 'Off'],
    ['grave', '` key (left of 1)'],
    ['caps', 'Caps Lock'],
];

const MODE_CHOICES = [
    ['collapsed', 'Control Strip (macOS)'],
    ['expanded', 'Expanded Control Strip'],
    ['function-keys', 'F1–F12'],
];

const SIZE_CHOICES = [
    ['compact', 'Compact'],
    ['normal', 'Normal'],
    ['large', 'Large'],
];

const CORNER_CHOICES = [
    ['theme', 'Theme default'],
    ['square', 'Square'],
    ['rounded', 'Rounded'],
    ['pill', 'Pill'],
];

const NOTIFICATION_CHOICES = [
    ['off', 'Off'],
    ['banner', 'Banner next to the controls'],
    ['fullwidth', 'Full width for a moment'],
    ['badge', 'Badges (app icon + count)'],
];

// Strip buttons the user can pick, with the icon the list shows for each.
const STRIP_BUTTONS = [
    ['mute', 'Mute', 'audio-volume-muted-symbolic'],
    ['volume', 'Volume (slider)', 'audio-volume-high-symbolic'],
    ['brightness', 'Brightness (slider)', 'display-brightness-symbolic'],
    ['play-pause', 'Play / Pause', 'media-playback-start-symbolic'],
    ['previous', 'Previous track', 'media-skip-backward-symbolic'],
    ['next', 'Next track', 'media-skip-forward-symbolic'],
    ['screenshot', 'Screenshot', 'camera-photo-symbolic'],
    ['lock', 'Lock screen', 'system-lock-screen-symbolic'],
    ['do-not-disturb', 'Do Not Disturb', 'notifications-disabled-symbolic'],
    ['night-light', 'Night Light', 'night-light-symbolic'],
    ['mic-mute', 'Microphone mute', 'microphone-sensitivity-muted-symbolic'],
    ['overview', 'Activities overview', 'focus-windows-symbolic'],
    ['apps', 'App grid', 'view-app-grid-symbolic'],
    ['clean', 'Cleaning mode', 'edit-clear-all-symbolic'],
    ['settings', 'Settings', 'emblem-system-symbolic'],
];

// A ComboRow bound to a string key through a list of [id, label] pairs.
function comboRow(settings, key, choices, props) {
    const row = new Adw.ComboRow({...props, model: Gtk.StringList.new(choices.map(([, label]) => label))});
    const current = () => Math.max(0, choices.findIndex(([id]) => id === settings.get_string(key)));
    row.selected = current();
    row.connect('notify::selected', () => {
        const [id] = choices[row.selected] ?? choices[0];
        if (settings.get_string(key) !== id)
            settings.set_string(key, id);
    });
    settings.connect(`changed::${key}`, () => {
        if (row.selected !== current())
            row.selected = current();
    });
    return row;
}

function spinRow(settings, key, title, subtitle, lower, upper) {
    const row = Adw.SpinRow.new_with_range(lower, upper, 1);
    row.title = title;
    row.subtitle = subtitle;
    settings.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
    return row;
}

export default class T1TouchBarPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window._settings = settings;
        window.set_default_size(640, 720);
        window.search_enabled = true;
        window.add(this._generalPage(settings));
        window.add(this._layoutPage(settings));
        window.add(this._appearancePage(settings));
        window.add(this._notificationsPage(settings));
    }

    _generalPage(settings) {
        const page = new Adw.PreferencesPage({title: 'General', icon_name: 'input-keyboard-symbolic'});

        const bar = new Adw.PreferencesGroup({
            title: 'Escape key',
            description: 'Holding Fn shows F1–F12 (and Esc, when it is shown).',
        });
        page.add(bar);
        const showEscape = new Adw.SwitchRow({
            title: 'Show Escape key',
            subtitle: 'Off gives the Touch Bar the whole width',
        });
        settings.bind('show-escape', showEscape, 'active', Gio.SettingsBindFlags.DEFAULT);
        bar.add(showEscape);

        const keyboard = new Adw.PreferencesGroup({title: 'Keyboard'});
        page.add(keyboard);
        const escapeKey = comboRow(settings, 'keyboard-escape', ESCAPE_CHOICES, {
            title: 'Escape on the keyboard',
            subtitle: 'A key that types Escape',
        });
        keyboard.add(escapeKey);
        const moveGrave = new Adw.SwitchRow({
            title: 'Move ` and ~ next to Left Shift',
            subtitle: 'ISO keyboards: the extra key left of Z. When off, ` can no longer be typed and Shift+key still types ~',
        });
        settings.bind('grave-to-lsgt', moveGrave, 'active', Gio.SettingsBindFlags.DEFAULT);
        keyboard.add(moveGrave);

        const warning = new Adw.ActionRow({
            title: 'No Escape key',
            subtitle: 'Escape is hidden from the Touch Bar and no keyboard key types it.',
            icon_name: 'dialog-warning-symbolic',
        });
        keyboard.add(warning);
        const error = new Adw.ActionRow({
            title: 'Keyboard option not applied',
            icon_name: 'dialog-error-symbolic',
            visible: false,
        });
        keyboard.add(error);

        const sync = () => {
            const key = settings.get_string('keyboard-escape');
            moveGrave.sensitive = key === 'grave';
            warning.visible = !settings.get_boolean('show-escape') && key === 'none';
            try {
                applyKeyboard(this.path, key, settings.get_boolean('grave-to-lsgt'));
                error.visible = false;
            } catch (e) {
                error.subtitle = e.message;
                error.visible = true;
            }
        };
        for (const key of ['show-escape', 'keyboard-escape', 'grave-to-lsgt'])
            settings.connect(`changed::${key}`, sync);
        sync();
        return page;
    }

    _layoutPage(settings) {
        const page = new Adw.PreferencesPage({title: 'Layout', icon_name: 'view-grid-symbolic'});

        const general = new Adw.PreferencesGroup({title: 'Layout'});
        page.add(general);
        general.add(comboRow(settings, 'default-mode', MODE_CHOICES, {
            title: 'Default view',
            subtitle: 'What the Touch Bar returns to',
        }));
        general.add(comboRow(settings, 'button-size', SIZE_CHOICES, {title: 'Button size'}));
        const nowPlaying = new Adw.SwitchRow({
            title: 'Now playing',
            subtitle: 'Song title and media buttons in the empty space while music plays',
        });
        settings.bind('now-playing', nowPlaying, 'active', Gio.SettingsBindFlags.DEFAULT);
        general.add(nowPlaying);
        const chargerFlash = new Adw.SwitchRow({
            title: 'Charger flash',
            subtitle: 'Show the charge level for a moment when the charger is plugged in',
        });
        settings.bind('charger-flash', chargerFlash, 'active', Gio.SettingsBindFlags.DEFAULT);
        general.add(chargerFlash);
        general.add(spinRow(settings, 'slider-timeout', 'Slider stays open',
            'Seconds after tapping brightness or volume', 1, 60));
        general.add(spinRow(settings, 'expanded-timeout', 'Expanded strip stays open',
            'Seconds; 0 keeps it open until closed', 0, 600));

        const strip = new Adw.PreferencesGroup({
            title: 'Control Strip buttons',
            description: 'Switch buttons on and use the arrows to order them (left to right).',
        });
        page.add(strip);
        const rows = [];
        const rebuild = () => {
            for (const row of rows)
                strip.remove(row);
            rows.length = 0;
            const chosen = settings.get_strv('strip-buttons');
            const ordered = [
                ...chosen.map(id => STRIP_BUTTONS.find(([b]) => b === id)).filter(Boolean),
                ...STRIP_BUTTONS.filter(([id]) => !chosen.includes(id)),
            ];
            for (const [id, label, icon] of ordered) {
                const on = chosen.includes(id);
                const row = new Adw.ActionRow({title: label});
                row.add_prefix(new Gtk.Image({icon_name: icon}));
                const index = chosen.indexOf(id);
                const move = (delta, iconName, tooltip) => {
                    const button = new Gtk.Button({
                        icon_name: iconName, tooltip_text: tooltip, valign: Gtk.Align.CENTER,
                        css_classes: ['flat'],
                        sensitive: on && index + delta >= 0 && index + delta < chosen.length,
                    });
                    button.connect('clicked', () => {
                        const next = [...chosen];
                        [next[index], next[index + delta]] = [next[index + delta], next[index]];
                        settings.set_strv('strip-buttons', next);
                    });
                    row.add_suffix(button);
                };
                move(-1, 'go-up-symbolic', 'Move left');
                move(1, 'go-down-symbolic', 'Move right');
                const toggle = new Gtk.Switch({active: on, valign: Gtk.Align.CENTER});
                toggle.connect('notify::active', () => {
                    const next = settings.get_strv('strip-buttons').filter(b => b !== id);
                    if (toggle.active)
                        next.push(id);
                    settings.set_strv('strip-buttons', next);
                });
                row.add_suffix(toggle);
                row.activatable_widget = toggle;
                strip.add(row);
                rows.push(row);
            }
        };
        settings.connect('changed::strip-buttons', () => GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            rebuild();
            return GLib.SOURCE_REMOVE;
        }));
        rebuild();

        const reset = new Gtk.Button({
            label: 'Reset buttons', halign: Gtk.Align.START, css_classes: ['flat'], margin_top: 6,
        });
        reset.connect('clicked', () => settings.reset('strip-buttons'));
        strip.set_header_suffix(reset);
        return page;
    }

    _appearancePage(settings) {
        const page = new Adw.PreferencesPage({title: 'Appearance', icon_name: 'applications-graphics-symbolic'});

        const look = new Adw.PreferencesGroup({
            title: 'Theme',
            description: 'The background stays black: the Touch Bar is an OLED panel, black pixels are off.',
        });
        page.add(look);
        look.add(comboRow(settings, 'theme', Object.entries(THEMES).map(([id, t]) => [id, t.name]),
            {title: 'Colours'}));
        look.add(comboRow(settings, 'corner-style', CORNER_CHOICES, {title: 'Button corners'}));

        const accent = new Adw.ActionRow({
            title: 'Accent colour',
            subtitle: 'Sliders, pressed and active buttons',
        });
        const colorButton = new Gtk.ColorDialogButton({
            dialog: new Gtk.ColorDialog({with_alpha: false}),
            valign: Gtk.Align.CENTER,
        });
        const useTheme = new Gtk.Button({
            label: 'Use theme', valign: Gtk.Align.CENTER, css_classes: ['flat'],
        });
        accent.add_suffix(useTheme);
        accent.add_suffix(colorButton);
        look.add(accent);
        const syncAccent = () => {
            const hex = settings.get_string('accent-color');
            const rgba = new Gdk.RGBA();
            const custom = hex && rgba.parse(hex);
            useTheme.sensitive = !!custom;
            accent.subtitle = custom ? `Custom: ${hex}` : 'From the theme';
            if (custom && !colorButton.rgba.equal(rgba))
                colorButton.rgba = rgba;
        };
        colorButton.connect('notify::rgba', () => {
            const c = colorButton.rgba;
            const hex = `#${[c.red, c.green, c.blue].map(v => Math.round(v * 255).toString(16).padStart(2, '0')).join('')}`;
            if (settings.get_string('accent-color') !== hex)
                settings.set_string('accent-color', hex);
        });
        useTheme.connect('clicked', () => settings.set_string('accent-color', ''));
        settings.connect('changed::accent-color', syncAccent);
        syncAccent();

        const icons = new Adw.PreferencesGroup({title: 'Icons'});
        page.add(icons);
        const iconChoices = [
            ['builtin', 'Touch Bar symbols'],
            ['system', 'GNOME icon theme'],
            ...listIconThemes().filter(([id]) => id !== 'Adwaita').map(([id, name]) => [id, name]),
        ];
        icons.add(comboRow(settings, 'icon-set', iconChoices, {
            title: 'Icon set',
            subtitle: 'Touch Bar symbols use the GNOME theme for buttons they have no symbol for',
        }));
        return page;
    }

    _notificationsPage(settings) {
        const page = new Adw.PreferencesPage({title: 'Notifications', icon_name: 'preferences-system-notifications-symbolic'});
        const group = new Adw.PreferencesGroup({
            title: 'Notifications on the Touch Bar',
            description: 'Follows GNOME: nothing shows in Do Not Disturb, for apps whose banners are off, or while the screen is locked. Tap a notification to open it.',
        });
        page.add(group);
        const style = comboRow(settings, 'notification-style', NOTIFICATION_CHOICES, {title: 'Style'});
        group.add(style);
        const timeout = spinRow(settings, 'notification-timeout', 'Shown for',
            'Seconds (banner and full width)', 2, 60);
        group.add(timeout);
        const body = new Adw.SwitchRow({
            title: 'Show message text',
            subtitle: 'Off shows only the title (more private)',
        });
        settings.bind('notification-body', body, 'active', Gio.SettingsBindFlags.DEFAULT);
        group.add(body);
        const sync = () => {
            const value = settings.get_string('notification-style');
            timeout.sensitive = value === 'banner' || value === 'fullwidth';
            body.sensitive = timeout.sensitive;
        };
        settings.connect('changed::notification-style', sync);
        sync();
        return page;
    }
}
