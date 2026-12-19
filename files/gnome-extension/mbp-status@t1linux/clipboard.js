// Clipboard history: text and images copied anywhere, kept in memory only
// (pinned text survives restarts in the settings). A shortcut (default
// Super+Shift+V; Super+V is GNOME's notification list) opens a searchable
// picker; picking an entry copies it and pastes it into the focused window.
// Copies marked by password managers (x-kde-passwordManagerHint) are skipped.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MENU_ENTRIES = 8;
const TERMINALS = /terminal|ptyxis|kgx|console|kitty|alacritty|wezterm|foot|konsole|tilix|xterm/i;

function preview(text, length = 60) {
    const flat = text.replace(/\s+/g, ' ').trim();
    return flat.length > length ? `${flat.slice(0, length - 1)}…` : flat;
}

export class ClipboardHistory {
    constructor(menu, settings) {
        this._settings = settings;
        this._entries = [];          // {kind:'text', text} | {kind:'image', bytes, mime, label}
        for (const text of settings.get_strv('clipboard-pins'))
            this._entries.push({kind: 'text', text, pinned: true});
        this._clipboard = St.Clipboard.get_default();

        this._sub = new PopupMenu.PopupSubMenuMenuItem('Clipboard history', true);
        this._sub.icon.icon_name = 'edit-paste-symbolic';
        menu.addMenuItem(this._sub);
        this._recent = new PopupMenu.PopupMenuSection();
        this._sub.menu.addMenuItem(this._recent);
        this._sub.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._sub.menu.addAction('Search history…', () => {
            menu.close();
            this.open();
        }, 'edit-find-symbolic');
        this._sub.menu.addAction('Clear history (keeps pinned)', () => this.clearUnpinned(), 'edit-clear-all-symbolic');

        global.display.get_selection().connectObject('owner-changed',
            (_sel, type, source) => this._onOwnerChanged(type, source), this);
        Main.wm.addKeybinding('clipboard-shortcut', settings, Meta.KeyBindingFlags.NONE,
            Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW, () => this.open());
        settings.connectObject('changed::clipboard-history', () => this._rebuildMenu(), this);
        this._rebuildMenu();
    }

    destroy() {
        Main.wm.removeKeybinding('clipboard-shortcut');
        global.display.get_selection().disconnectObject(this);
        this._settings.disconnectObject(this);
        this._dialog?.close();
        this._entries = [];
        this._sub.destroy();
    }

    get _enabled() {
        return this._settings.get_boolean('clipboard-history');
    }

    _onOwnerChanged(type, source) {
        if (!this._enabled || type !== Meta.SelectionType.SELECTION_CLIPBOARD || !source)
            return;
        const mimes = source.get_mimetypes();
        if (mimes.includes('x-kde-passwordManagerHint'))
            return;
        const image = mimes.find(m => m === 'image/png') ?? mimes.find(m => m.startsWith('image/'));
        const hasText = mimes.some(m => m.startsWith('text/') || m === 'UTF8_STRING' || m === 'STRING');
        if (hasText) {
            this._clipboard.get_text(St.ClipboardType.CLIPBOARD, (_c, text) => {
                if (text && text.trim())
                    this._add({kind: 'text', text});
            });
        } else if (image) {
            this._clipboard.get_content(St.ClipboardType.CLIPBOARD, image, (_c, bytes) => {
                const size = bytes?.get_size() ?? 0;
                if (size > 0 && size <= MAX_IMAGE_BYTES)
                    this._add({kind: 'image', bytes, mime: image, label: `Image · ${Math.round(size / 1024)} KB`});
            });
        }
    }

    _same(a, b) {
        if (a.kind !== b.kind)
            return false;
        if (a.kind === 'text')
            return a.text === b.text;
        return a.bytes.get_size() === b.bytes.get_size() && a.bytes.equal(b.bytes);
    }

    _add(entry) {
        const old = this._entries.findIndex(e => this._same(e, entry));
        if (old >= 0) {
            entry.pinned = this._entries[old].pinned;
            this._entries.splice(old, 1);
        }
        this._entries.unshift(entry);
        const limit = this._settings.get_int('clipboard-size');
        let unpinned = 0;
        this._entries = this._entries.filter(e => e.pinned || ++unpinned <= limit);
        this._rebuildMenu();
    }

    clearUnpinned() {
        this._entries = this._entries.filter(e => e.pinned);
        this._rebuildMenu();
    }

    togglePin(entry) {
        if (entry.kind !== 'text')
            return;
        entry.pinned = !entry.pinned;
        this._settings.set_strv('clipboard-pins',
            this._entries.filter(e => e.pinned && e.kind === 'text').map(e => e.text));
        this._rebuildMenu();
    }

    _rebuildMenu() {
        this._sub.visible = this._enabled;
        this._recent.removeAll();
        const shown = this._entries.slice(0, MENU_ENTRIES);
        if (!shown.length) {
            this._recent.addMenuItem(new PopupMenu.PopupMenuItem('Nothing copied yet', {reactive: false}));
            return;
        }
        for (const entry of shown) {
            const label = entry.kind === 'text' ? preview(entry.text, 44) : entry.label;
            const item = this._recent.addAction(`${entry.pinned ? '📌 ' : ''}${label}`,
                () => this.use(entry, false));
            if (entry.kind === 'image')
                item.insert_child_at_index(new St.Icon({gicon: Gio.BytesIcon.new(entry.bytes), icon_size: 32}), 0);
        }
    }

    // Copy an entry back; with paste, also paste it into the focused window.
    use(entry, paste) {
        if (entry.kind === 'text') {
            this._clipboard.set_text(St.ClipboardType.CLIPBOARD, entry.text);
        } else {
            this._clipboard.set_content(St.ClipboardType.CLIPBOARD, entry.mime, entry.bytes);
        }
        this._add(entry);
        if (paste && this._settings.get_boolean('clipboard-paste'))
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 120, () => {
                this._paste();
                return GLib.SOURCE_REMOVE;
            });
    }

    // Ctrl+V (Ctrl+Shift+V in terminals) into the focused window.
    _paste() {
        const window = global.display.get_focus_window();
        const terminal = TERMINALS.test(window?.get_wm_class() ?? '');
        this._keyboard ??= Clutter.get_default_backend().get_default_seat()
            .create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
        const vk = this._keyboard;
        const t = GLib.get_monotonic_time();
        const P = Clutter.KeyState.PRESSED;
        const R = Clutter.KeyState.RELEASED;
        vk.notify_keyval(t, Clutter.KEY_Control_L, P);
        if (terminal)
            vk.notify_keyval(t, Clutter.KEY_Shift_L, P);
        vk.notify_keyval(t, Clutter.KEY_v, P);
        vk.notify_keyval(t, Clutter.KEY_v, R);
        if (terminal)
            vk.notify_keyval(t, Clutter.KEY_Shift_L, R);
        vk.notify_keyval(t, Clutter.KEY_Control_L, R);
    }

    open() {
        if (!this._enabled || this._dialog)
            return;
        this._dialog = new ClipboardDialog(this);
        this._dialog.connect('closed', () => {
            this._dialog = null;
        });
        this._dialog.open();
    }

    get entries() {
        return this._entries;
    }
}

const ClipboardDialog = GObject.registerClass(
class ClipboardDialog extends ModalDialog.ModalDialog {
    _init(history) {
        super._init({styleClass: 'mbp-clip-dialog', destroyOnClose: true});
        this._history = history;
        this._entry = new St.Entry({
            style_class: 'mbp-clip-search', hint_text: 'Search clipboard history…',
            can_focus: true, x_expand: true,
        });
        this.contentLayout.add_child(this._entry);
        this._list = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'mbp-clip-list'});
        const scroll = new St.ScrollView({
            style_class: 'mbp-clip-scroll', hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC, x_expand: true,
        });
        scroll.set_child(this._list);
        this.contentLayout.add_child(scroll);
        this.addButton({label: 'Close', action: () => this.close(), key: Clutter.KEY_Escape});

        this._entry.clutter_text.connect('text-changed', () => this._fill());
        this._entry.clutter_text.connect('activate', () => this._firstAction?.());
        this._entry.clutter_text.connect('key-press-event', (_a, event) => {
            if (event.get_key_symbol() === Clutter.KEY_Down) {
                this._firstButton?.grab_key_focus();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        this._fill();
        this.setInitialKeyFocus(this._entry);
    }

    _fill() {
        this._list.destroy_all_children();
        this._firstAction = null;
        this._firstButton = null;
        const query = this._entry.get_text().toLowerCase();
        const matches = this._history.entries.filter(e =>
            !query || (e.kind === 'text' ? e.text.toLowerCase().includes(query) : e.label.toLowerCase().includes(query)));
        if (!matches.length) {
            this._list.add_child(new St.Label({text: query ? 'No matches' : 'Nothing copied yet', style_class: 'mbp-clip-empty'}));
            return;
        }
        for (const entry of matches.slice(0, 50)) {
            const row = new St.BoxLayout({x_expand: true});
            if (entry.kind === 'image')
                row.add_child(new St.Icon({gicon: Gio.BytesIcon.new(entry.bytes), icon_size: 48, style_class: 'mbp-clip-thumb'}));
            row.add_child(new St.Label({
                text: entry.kind === 'text' ? preview(entry.text, 90) : entry.label,
                x_expand: true, y_align: Clutter.ActorAlign.CENTER,
            }));
            const button = new St.Button({
                style_class: 'mbp-clip-item button', can_focus: true, x_expand: true,
                child: row,
            });
            const choose = () => {
                this.close();
                this._history.use(entry, true);
            };
            button.connect('clicked', choose);
            this._firstAction ??= choose;
            this._firstButton ??= button;
            if (entry.kind === 'text') {
                const pin = new St.Button({
                    style_class: 'mbp-clip-pin button', can_focus: true,
                    child: new St.Label({text: entry.pinned ? '📌' : 'Pin'}),
                });
                pin.connect('clicked', () => {
                    this._history.togglePin(entry);
                    this._fill();
                });
                const line = new St.BoxLayout({x_expand: true});
                line.add_child(button);
                line.add_child(pin);
                this._list.add_child(line);
            } else {
                this._list.add_child(button);
            }
        }
    }
});
