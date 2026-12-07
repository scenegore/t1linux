// Keyboard Escape: small XKB symbols shipped in xkb/ are installed into
// ~/.config/xkb (libxkbcommon reads it; Mutter applies a changed
// xkb-options list at once). Only options named t1linux:* are touched in
// org.gnome.desktop.input-sources xkb-options, so other options survive.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const MARKER = 't1linux';

export function applyKeyboard(path, key, graveToLsgt) {
    const wanted = [];
    if (key === 'grave')
        wanted.push(graveToLsgt ? 't1linux:grave_escape_lsgt' : 't1linux:grave_escape');
    else if (key === 'caps')
        wanted.push('t1linux:caps_escape');
    if (wanted.length)
        installXkb(path);

    const input = new Gio.Settings({schema_id: 'org.gnome.desktop.input-sources'});
    const options = input.get_strv('xkb-options');
    const next = [...options.filter(o => !o.startsWith(`${MARKER}:`)), ...wanted];
    if (next.join(',') !== options.join(','))
        input.set_strv('xkb-options', next);
}

// Copies the rules and symbols into ~/.config/xkb unless a rules file
// that is not ours already exists there.
function installXkb(path) {
    const target = GLib.build_filenamev([GLib.get_user_config_dir(), 'xkb']);
    for (const [dir, name] of [['rules', 'evdev'], ['symbols', 't1linux']]) {
        const source = Gio.File.new_for_path(GLib.build_filenamev([path, 'xkb', dir, name]));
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
