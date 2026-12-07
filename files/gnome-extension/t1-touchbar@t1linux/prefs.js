// Preferences: Escape on the Touch Bar or on the keyboard.
//
// The keyboard options are small XKB symbols shipped in xkb/ and installed
// into ~/.config/xkb (libxkbcommon reads it; Mutter applies a changed
// xkb-options list at once). Only options named t1linux:* are touched in
// org.gnome.desktop.input-sources xkb-options, so other options survive.

import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

const MARKER = 't1linux';
const ESCAPE_CHOICES = [
    ['none', 'Off'],
    ['grave', '` key (left of 1)'],
    ['caps', 'Caps Lock'],
];

export default class T1TouchBarPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window._settings = settings;
        window.set_default_size(560, 520);

        const page = new Adw.PreferencesPage({title: 'Touch Bar', icon_name: 'input-keyboard-symbolic'});
        window.add(page);

        const bar = new Adw.PreferencesGroup({
            title: 'Touch Bar',
            description: 'Holding Fn always shows Esc and F1–F12.',
        });
        page.add(bar);
        const showEscape = new Adw.SwitchRow({
            title: 'Show Escape key',
            subtitle: 'Off gives the Control Strip the whole bar',
        });
        settings.bind('show-escape', showEscape, 'active', Gio.SettingsBindFlags.DEFAULT);
        bar.add(showEscape);

        const keyboard = new Adw.PreferencesGroup({title: 'Keyboard'});
        page.add(keyboard);
        const escapeKey = new Adw.ComboRow({
            title: 'Escape on the keyboard',
            subtitle: 'A key that types Escape',
            model: Gtk.StringList.new(ESCAPE_CHOICES.map(([, label]) => label)),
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
            subtitle: 'Escape is hidden from the Touch Bar and no keyboard key types it; only Fn shows it.',
            icon_name: 'dialog-warning-symbolic',
        });
        keyboard.add(warning);
        const error = new Adw.ActionRow({
            title: 'Keyboard option not applied',
            icon_name: 'dialog-error-symbolic',
            visible: false,
        });
        keyboard.add(error);

        const current = () => ESCAPE_CHOICES.findIndex(([id]) => id === settings.get_string('keyboard-escape'));
        escapeKey.selected = Math.max(0, current());
        escapeKey.connect('notify::selected', () => {
            const [id] = ESCAPE_CHOICES[escapeKey.selected] ?? ESCAPE_CHOICES[0];
            if (settings.get_string('keyboard-escape') !== id)
                settings.set_string('keyboard-escape', id);
        });

        const sync = () => {
            const key = settings.get_string('keyboard-escape');
            if (escapeKey.selected !== current())
                escapeKey.selected = Math.max(0, current());
            moveGrave.sensitive = key === 'grave';
            warning.visible = !settings.get_boolean('show-escape') && key === 'none';
            try {
                this._applyKeyboard(key, settings.get_boolean('grave-to-lsgt'));
                error.visible = false;
            } catch (e) {
                error.subtitle = e.message;
                error.visible = true;
            }
        };
        for (const key of ['show-escape', 'keyboard-escape', 'grave-to-lsgt'])
            settings.connect(`changed::${key}`, sync);
        sync();
    }

    _applyKeyboard(key, graveToLsgt) {
        const wanted = [];
        if (key === 'grave')
            wanted.push(graveToLsgt ? 't1linux:grave_escape_lsgt' : 't1linux:grave_escape');
        else if (key === 'caps')
            wanted.push('t1linux:caps_escape');
        if (wanted.length)
            this._installXkb();

        const input = new Gio.Settings({schema_id: 'org.gnome.desktop.input-sources'});
        const options = input.get_strv('xkb-options');
        const next = [...options.filter(o => !o.startsWith(`${MARKER}:`)), ...wanted];
        if (next.join(',') !== options.join(','))
            input.set_strv('xkb-options', next);
    }

    // Copies the rules and symbols into ~/.config/xkb unless a rules file
    // that is not ours already exists there.
    _installXkb() {
        const target = GLib.build_filenamev([GLib.get_user_config_dir(), 'xkb']);
        for (const [dir, name] of [['rules', 'evdev'], ['symbols', 't1linux']]) {
            const source = Gio.File.new_for_path(GLib.build_filenamev([this.path, 'xkb', dir, name]));
            const dest = Gio.File.new_for_path(GLib.build_filenamev([target, dir, name]));
            const [, bytes] = source.load_contents(null);
            if (dest.query_exists(null)) {
                const [, existing] = dest.load_contents(null);
                const text = new TextDecoder().decode(existing);
                if (text === new TextDecoder().decode(bytes))
                    continue;
                if (dir === 'rules' && !text.includes(`${MARKER}:`))
                    throw new Error(`${dest.get_path()} already exists; add the t1linux options from ${source.get_path()} to it by hand`);
            }
            GLib.mkdir_with_parents(GLib.build_filenamev([target, dir]), 0o755);
            dest.replace_contents(bytes, null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);
        }
    }
}
