// Touch Bar layout logic, macOS style:
//
//   [Esc] [ app region ...................... ] [‹][☀][🔊][🔇]   collapsed strip
//   [Esc] [×][☀-][☀+] [▦][⊞] [⌨-][⌨+] [⏮][⏯][⏭] [🔇][🔉][🔊]       expanded strip
//   [Esc] [×][☀][━━━━━━━━━━━━●━━━━━━━━━━━━━━━━][☀]                slider
//   [Esc] [F1][F2] … [F12]                             [‹]          function keys
//
// Esc and the Fn row belong to the renderer; everything right of Esc is ours.
// With show-escape off the scene says escape:false and the whole bar is ours
// (Fn then shows F1-F12 without Esc). The app region left of the collapsed
// strip shows, by priority: a notification banner, notification badges and
// the playing song. A full-width notification covers everything for a moment.
//
// Which strip buttons, the default mode, sizes, timeouts, theme, icon set and
// notification style come from the preferences (schemas/). Glyphs are the
// renderer's built-in symbols or icon tiles from an icon theme (icons.js).
// The renderer animates every change of scene (items are matched by id;
// `from` names the item a new one grows out of) and draws this same default
// layout itself when no client is connected (login screen): the constants
// below mirror local_strip.rs in t1bridge, keep the two in step.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {FingerprintRecovery} from './fingerprint.js';
import {FunctionKeys} from './fkeys.js';
import {IconResolver} from './icons.js';
import {applyKeyboard} from './keyboard.js';
import {NotificationWatcher} from './notifications.js';
import {NowPlaying} from './nowplaying.js';
import {ChargerFlash} from './charger.js';
import {CleaningMode} from './clean.js';
import {Presence} from './presence.js';
import {SceneLink} from './link.js';
import {SystemControls} from './system.js';
import {resolveTheme} from './theme.js';
import {Tiles} from './tiles.js';

// Measured on a native macOS Touch Bar rendering (px at 60 px height).
const DIVIDER = 4;
const GROUP_GAP = 32;
const EDGE_GAP = 8;
const STRIP_CHEVRON = 30;
const BUTTON_SIZES = {compact: 110, normal: 140, large: 170};
const CLOSE_ZONE = 84;
const SLIDER_PLATE = 678;
const SLIDER_CLOSE_OFFSET = 70;
const SLIDER_LOW_ICON = 68;
const SLIDER_TRACK_START = 149;
const SLIDER_TRACK_END = 532;
const SLIDER_HIGH_ICON = 610;
const SLIDER_KNOB = 28;

const ICON_SIZE = 34;
const APP_ICON_SIZE = 40;
const TEXT_SIZE = 22;
const BADGE_WIDTH = 104;
const MEDIA_BUTTON = 86;
const MIN_NOW_PLAYING = 420;
const NOTIFICATION_CLOSE = 64;
const DRAGGED_SLIDER_TIMEOUT_MS = 700;
const STRIP_FROM_FKEYS_TIMEOUT_MS = 10000;
const RENDER_COALESCE_MS = 16;
const CLEAN_HOLD_MS = 1500;

const KEYBOARD_KEYS = ['keyboard-escape', 'grave-to-lsgt'];
const THEME_KEYS = ['theme', 'accent-color', 'corner-style', 'icon-set'];

// Every button: a renderer symbol (macOS look) and a freedesktop icon name.
// Functions are evaluated against the controller for live state.
const CATALOG = {
    'mute': {symbol: 'speaker-mute', icon: 'audio-volume-muted-symbolic', tap: c => c._system.toggleMute()},
    'volume': {
        symbol: c => c._system.volumeSymbol(), icon: c => c._system.volumeIconName(),
        slider: 'volume', available: c => c._system.hasVolume,
    },
    'brightness': {
        symbol: 'sun', icon: 'display-brightness-symbolic',
        slider: 'brightness', available: c => c._system.hasBrightness,
    },
    'play-pause': {
        symbol: c => c._nowPlaying.active?.status === 'Playing' ? 'pause' : 'play',
        icon: c => c._nowPlaying.active?.status === 'Playing'
            ? 'media-playback-pause-symbolic' : 'media-playback-start-symbolic',
        tap: c => c._nowPlaying.call('PlayPause'),
    },
    'previous': {symbol: 'rewind', icon: 'media-skip-backward-symbolic', tap: c => c._nowPlaying.call('Previous')},
    'next': {symbol: 'fast-forward', icon: 'media-skip-forward-symbolic', tap: c => c._nowPlaying.call('Next')},
    'screenshot': {icon: 'camera-photo-symbolic', tap: c => c._system.screenshot()},
    'lock': {icon: 'system-lock-screen-symbolic', tap: c => c._system.lockScreen()},
    'do-not-disturb': {
        icon: c => c._system.doNotDisturb ? 'notifications-disabled-symbolic'
            : 'preferences-system-notifications-symbolic',
        active: c => c._system.doNotDisturb, tap: c => c._system.toggleDoNotDisturb(),
    },
    'night-light': {
        icon: c => c._system.nightLight ? 'night-light-symbolic' : 'night-light-disabled-symbolic',
        active: c => c._system.nightLight, tap: c => c._system.toggleNightLight(),
    },
    'mic-mute': {
        icon: c => c._system.micMuted ? 'microphone-sensitivity-muted-symbolic'
            : 'audio-input-microphone-symbolic',
        active: c => c._system.micMuted, tap: c => c._system.toggleMic(),
    },
    'overview': {symbol: 'mission-control', icon: 'focus-windows-symbolic', tap: c => c._system.toggleOverview()},
    'apps': {symbol: 'launchpad', icon: 'view-app-grid-symbolic', tap: c => c._system.showApps()},
    'settings': {icon: 'emblem-system-symbolic', tap: c => c._system.openSettings()},
    'clean': {icon: ['edit-clear-all-symbolic', 'edit-clear-symbolic'], tap: c => c._cleaning.start()},
    // expanded strip and sliders
    // Down/up pairs: distinct low/high icons (first one the theme has); a
    // theme missing either half uses the renderer's symbols for both, so a
    // pair never shows the same icon twice or mixes two styles.
    'brightness-down': {
        symbol: 'sun-small', pair: 'brightness-up', tap: c => c._system.stepBrightness(false),
        icon: ['display-brightness-low-symbolic', 'brightness-low-symbolic', 'low-brightness-symbolic'],
    },
    'brightness-up': {
        symbol: 'sun-large', pair: 'brightness-down', tap: c => c._system.stepBrightness(true),
        icon: ['display-brightness-high-symbolic', 'brightness-high-symbolic', 'high-brightness-symbolic'],
    },
    'keyboard-down': {
        symbol: 'keyboard-low', pair: 'keyboard-up', tap: c => c._system.stepKeyboard(false),
        icon: ['keyboard-brightness-low-symbolic', 'keyboard-brightness-medium-symbolic'],
    },
    'keyboard-up': {
        symbol: 'keyboard-high', pair: 'keyboard-down', tap: c => c._system.stepKeyboard(true),
        icon: ['keyboard-brightness-high-symbolic'],
    },
    'volume-down': {
        symbol: 'speaker-1', pair: 'volume-up', tap: c => c._system.stepVolume(false),
        icon: ['audio-volume-low-symbolic'],
    },
    'volume-up': {
        symbol: 'speaker-3', pair: 'volume-down', tap: c => c._system.stepVolume(true),
        icon: ['audio-volume-high-symbolic'],
    },
};

const value = (v, c) => typeof v === 'function' ? v(c) : v;

export class Controller {
    constructor(settings) {
        // An extension.js cached from before settings existed passes none.
        this._settings = settings ?? Extension.lookupByUUID('t1-touchbar@t1linux')
            .getSettings('org.gnome.shell.extensions.t1-touchbar');
        this._settingsId = 0;
        this._interface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        this._hello = null;
        this._mode = null;
        this._previousMode = 'collapsed';
        this._timeoutId = 0;
        this._renderId = 0;
        this._drag = null;
        this._theme = null;
        this._link = new SceneLink({
            onHello: hello => this._onHello(hello),
            onEvent: event => this._onEvent(event),
            onDisconnect: () => {
                this._hello = null;
            },
        });
        this._tiles = new Tiles(this._link);
        this._icons = new IconResolver();
        this._system = new SystemControls(() => this._queueRender());
        this._nowPlaying = new NowPlaying(() => this._queueRender());
        this._charger = new ChargerFlash(() => this._queueRender());
        this._cleaning = new CleaningMode(() => this._queueRender());
        this._cleanHold = null;
        this._notifications = new NotificationWatcher(() => this._queueRender());
        this._notifications.available = () =>
            !!this._hello && this._settings.get_string('notification-style') !== 'off';
        this._fkeys = new FunctionKeys();
        this._presence = new Presence(() => this._sendPresence());
        this._fingerprint = new FingerprintRecovery();
    }

    enable() {
        this._settingsId = this._settings.connect('changed', (_s, key) => this._onSetting(key));
        this._interface.connectObject('changed::accent-color', () => this._onSetting('theme'),
            'changed::icon-theme', () => this._onSetting('icon-set'), this);
        this._loadSettings();
        this._applyKeyboard();
        this._fingerprint.start();
        this._presence.start();
        this._nowPlaying.start();
        this._charger.start();
        this._notifications.start();
        this._link.start();
    }

    disable() {
        if (this._settingsId) {
            this._settings.disconnect(this._settingsId);
            this._settingsId = 0;
        }
        this._interface.disconnectObject(this);
        this._clearTimeout();
        if (this._renderId) {
            GLib.source_remove(this._renderId);
            this._renderId = 0;
        }
        this._system.destroy();
        this._nowPlaying.stop();
        this._charger.stop();
        this._stopCleanHoldTick();
        this._cleaning.destroy();
        this._notifications.stop();
        this._fkeys.destroy();
        this._presence.stop();
        this._fingerprint.stop();
        this._link.stop();
    }

    _onSetting(key) {
        if (KEYBOARD_KEYS.includes(key)) {
            this._applyKeyboard();
            return;
        }
        if (THEME_KEYS.includes(key) || key === 'icon-set')
            this._theme = null;
        this._loadSettings();
        if (key === 'default-mode')
            this._goDefault();
        this._queueRender();
    }

    _loadSettings() {
        const s = this._settings;
        this._icons.iconSet = s.get_string('icon-set');
        this._notifications.timeoutMs = s.get_uint('notification-timeout') * 1000;
        this._mode ??= this._defaultMode();
    }

    _defaultMode() {
        const mode = this._settings.get_string('default-mode');
        return mode === 'function-keys' ? 'fkeys' : mode === 'expanded' ? 'expanded' : 'collapsed';
    }

    _themeNow() {
        this._theme ??= resolveTheme(this._settings);
        return this._theme;
    }

    _onHello(hello) {
        if (hello.version !== 1)
            return;
        this._hello = hello;
        this._tiles.reset();
        this._sendPresence();
        this._render();
    }

    _sendPresence() {
        if (this._hello)
            this._link.send(this._presence.message());
    }

    // ---- modes

    _setMode(mode, timeoutMs = 0) {
        if (mode !== this._mode)
            this._previousMode = this._mode;
        this._mode = mode;
        this._armTimeout(timeoutMs);
        this._render();
    }

    _goDefault() {
        this._clearTimeout();
        this._previousMode = this._mode;
        this._mode = this._defaultMode();
        this._drag = null;
        this._render();
    }

    _sliderTimeoutMs() {
        return this._settings.get_uint('slider-timeout') * 1000;
    }

    _expandedTimeoutMs() {
        if (this._defaultMode() === 'expanded')
            return 0;
        return this._settings.get_uint('expanded-timeout') * 1000;
    }

    // How long a non-default collapsed strip stays before the default returns.
    _returnTimeoutMs() {
        return (this._settings.get_uint('expanded-timeout') || 30) * 1000;
    }

    _armTimeout(timeoutMs) {
        this._clearTimeout();
        if (timeoutMs <= 0)
            return;
        this._timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, timeoutMs, () => {
            this._timeoutId = 0;
            this._goDefault();
            return GLib.SOURCE_REMOVE;
        });
    }

    _clearTimeout() {
        if (this._timeoutId) {
            GLib.source_remove(this._timeoutId);
            this._timeoutId = 0;
        }
    }

    // ---- input

    _onEvent(event) {
        if (this._cleaning.active) {
            if (event.id === 'clean-exit' && (event.type === 'tap' || event.type === 'repeat'))
                this._onCleanHold();
            return;
        }
        switch (event.type) {
        case 'tap':
        case 'repeat':
            this._onTap(event.id, event.type === 'repeat');
            break;
        case 'slide':
            this._onSlide(event);
            break;
        case 'drag':
            this._onDrag(event);
            break;
        }
    }

    // Cleaning mode ends only on a ~1.5 s hold of its button, so wiping the
    // Touch Bar does not end it. A hold sends a tap, then repeats from 350 ms
    // every 90 ms; a gap means the finger left.
    _onCleanHold() {
        const now = GLib.get_monotonic_time() / 1000;
        if (!this._cleanHold || now - this._cleanHold.last > 400)
            this._cleanHold = {start: now, last: now};
        this._cleanHold.last = now;
        if (now - this._cleanHold.start >= CLEAN_HOLD_MS) {
            this._stopCleanHoldTick();
            this._cleanHold = null;
            this._cleaning.stop();
            return;
        }
        // Repeats come every 90 ms; a 40 ms tick keeps the fill smooth and
        // empties it once the finger has been off for 400 ms.
        if (!this._cleanHoldTick) {
            this._cleanHoldTick = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 40, () => {
                const held = this._cleanHold &&
                    GLib.get_monotonic_time() / 1000 - this._cleanHold.last < 400;
                this._queueRender();
                if (held)
                    return GLib.SOURCE_CONTINUE;
                this._cleanHoldTick = 0;
                return GLib.SOURCE_REMOVE;
            });
        }
        this._queueRender();
    }

    _stopCleanHoldTick() {
        if (this._cleanHoldTick) {
            GLib.source_remove(this._cleanHoldTick);
            this._cleanHoldTick = 0;
        }
    }

    _cleaningScene() {
        const {width} = this._hello;
        const start = EDGE_GAP;
        const buttonWidth = 220;
        const buttonX = width - EDGE_GAP - buttonWidth;
        const items = [{id: 'clean-plate', x: start, width: buttonX - GROUP_GAP - start, kind: 'label'}];
        let x = start + 16;
        const look = this._icons.resolve({icon: 'system-lock-screen-symbolic'}, ICON_SIZE);
        const tile = look?.path
            ? this._tiles.icon(look.path, ICON_SIZE, look.symbolic ? this._themeNow().accent : null)
            : null;
        if (tile) {
            items.push({id: 'clean-icon', x, width: 48, kind: 'label', style: 'none', tile});
            x += 60;
        }
        const left = this._cleaning.secondsLeft;
        const clock = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
        const text = this._text(`Cleaning: keys and trackpad off  ·  Esc ×5 also ends  ·  ${clock}`,
            {maxWidth: buttonX - GROUP_GAP - x - 16});
        if (text)
            items.push({id: 'clean-text', x, width: text.width, kind: 'label', style: 'none', tile: text.key});
        const now = GLib.get_monotonic_time() / 1000;
        const holding = this._cleanHold && now - this._cleanHold.last < 400;
        // While held, the button turns grey and fills with the accent colour
        // from the left; full = finished. Labels take no touches, so the fill
        // and the text on top leave the button itself under the finger.
        const progress = holding ? Math.min(1, (now - this._cleanHold.start) / CLEAN_HOLD_MS) : 0;
        items.push({id: 'clean-exit', x: buttonX, width: buttonWidth, repeat: true,
            style: holding ? 'plate' : 'accent'});
        const fill = Math.round(buttonWidth * progress);
        if (fill >= 12)
            items.push({id: 'clean-fill', x: buttonX, width: fill, kind: 'label', style: 'accent'});
        const label = this._text(holding ? 'Keep holding…' : 'Hold to finish', {weight: 'bold'});
        if (label) {
            items.push({
                id: 'clean-exit-text', x: buttonX + Math.round((buttonWidth - label.width) / 2),
                width: label.width, kind: 'label', style: 'none', tile: label.key,
            });
        }
        return items;
    }

    _onTap(id, repeat) {
        if (id === 'strip-expand') {
            this._setMode('expanded', this._expandedTimeoutMs());
            return;
        }
        if (id === 'fkeys-strip') {
            this._setMode('collapsed', STRIP_FROM_FKEYS_TIMEOUT_MS);
            return;
        }
        if (id === 'close') {
            this._drag = null;
            // Closing goes one level down: slider/expanded -> collapsed,
            // or back to the default when that is the strip anyway.
            const target = this._defaultMode() === 'fkeys' ? 'fkeys' : 'collapsed';
            this._setMode(target, target === this._defaultMode() ? 0 : this._returnTimeoutMs());
            return;
        }
        if (id === 'notif') {
            this._notifications.activateCurrent();
            return;
        }
        if (id === 'notif-close') {
            this._notifications.hideCurrent();
            return;
        }
        let m;
        if ((m = /^badge-(\d+)$/.exec(id))) {
            this._notifications.activateBadge(Number(m[1]));
            return;
        }
        if ((m = /^fkey-(\d+)$/.exec(id))) {
            this._fkeys.press(Number(m[1]));
            return;
        }
        const name = id.replace(/^(strip|np)-/, '');
        const def = CATALOG[name];
        if (!def)
            return;
        if (def.slider && id.startsWith('strip-')) {
            this._setMode(`slider-${def.slider}`, this._sliderTimeoutMs());
            return;
        }
        def.tap?.(this);
        if (this._mode === 'expanded' && !repeat)
            this._armTimeout(this._expandedTimeoutMs());
        this._queueRender();
    }

    _sliderTarget() {
        if (this._mode === 'slider-brightness')
            return 'brightness';
        if (this._mode === 'slider-volume')
            return 'volume';
        return null;
    }

    _setLevel(target, level) {
        if (target === 'brightness')
            this._system.brightness = level;
        else if (target === 'volume')
            this._system.setVolume(level);
    }

    _level(target) {
        return target === 'brightness' ? this._system.brightness : this._system.volume;
    }

    _onSlide(event) {
        const target = this._sliderTarget();
        if (event.id !== 'slider' || !target)
            return;
        this._setLevel(target, event.value / 1000);
        // Keep a tapped-open slider up while it is used.
        this._armTimeout(event.phase === 'end' ? this._sliderTimeoutMs() : 0);
    }

    // Press-and-slide on the strip's brightness or volume button.
    _onDrag(event) {
        const target = {'strip-brightness': 'brightness', 'strip-volume': 'volume'}[event.id];
        if (!target)
            return;
        if (event.phase === 'begin') {
            this._drag = {target, start: this._level(target)};
            this._setMode(`slider-${target}`);
            return;
        }
        if (!this._drag || this._drag.target !== target)
            return;
        const track = Math.max(1, this._sliderBounds().width);
        this._setLevel(target, this._drag.start + event.dx / track);
        if (event.phase === 'end') {
            this._drag = null;
            this._armTimeout(DRAGGED_SLIDER_TIMEOUT_MS);
        }
    }

    _applyKeyboard() {
        try {
            applyKeyboard(Extension.lookupByUUID('t1-touchbar@t1linux').path,
                this._settings.get_string('keyboard-escape'),
                this._settings.get_boolean('grave-to-lsgt'));
        } catch (e) {
            logError(e, 't1-touchbar: keyboard Escape option not applied');
        }
    }

    // ---- look

    // Item fields for a catalog button: a renderer symbol or an icon tile.
    _look(name) {
        const def = CATALOG[name];
        if (!def)
            return {};
        const symbol = value(def.symbol, this);
        if (def.pair && !this._icons.findAny(CATALOG[def.pair].icon, ICON_SIZE))
            return symbol ? {symbol} : {};
        const look = this._icons.resolve({symbol, icon: value(def.icon, this)}, ICON_SIZE);
        if (!look)
            return {};
        if (look.symbol)
            return {symbol: look.symbol};
        const tile = this._tiles.icon(look.path, ICON_SIZE, look.symbolic ? this._themeNow().glyph : null);
        return tile ? {tile} : {};
    }

    _style(name) {
        return value(CATALOG[name]?.active, this) ? {style: 'accent'} : {};
    }

    _text(string, options = {}) {
        const key = this._tiles.text(string, {size: TEXT_SIZE, color: this._themeNow().glyph, ...options});
        return key ? {key, width: this._tiles.width(key)} : null;
    }

    // ---- layout

    _showEscape() {
        return this._settings.get_boolean('show-escape');
    }

    // Left edge of the area the scene may use.
    _left() {
        return this._showEscape() ? this._hello.left : 0;
    }

    _queueRender() {
        if (this._renderId || !this._hello)
            return;
        this._renderId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, RENDER_COALESCE_MS, () => {
            this._renderId = 0;
            this._render();
            return GLib.SOURCE_REMOVE;
        });
    }

    _stripButtons() {
        return this._settings.get_strv('strip-buttons')
            .filter(name => CATALOG[name] && value(CATALOG[name].available ?? true, this));
    }

    // The collapsed strip, left to right: one container at the right edge.
    _collapsedLayout() {
        const button = BUTTON_SIZES[this._settings.get_string('button-size')] ?? BUTTON_SIZES.normal;
        const names = this._stripButtons();
        // Left to right: the expand chevron, then the chosen buttons.
        const slots = names.map(name => [`strip-${name}`, button, name, !!CATALOG[name].slider]);
        slots.unshift(['strip-expand', STRIP_CHEVRON, null, false]);
        let x = this._hello.width;
        const layout = [];
        for (const [id, width, name, draggable] of slots.reverse()) {
            x -= width;
            layout.unshift({id, x, width, name, draggable});
            x -= DIVIDER;
        }
        // Never let a long button list run past the left edge.
        return layout.filter(slot => slot.x >= this._left() + EDGE_GAP);
    }

    _anchorCenter(anchor) {
        const slot = this._collapsedLayout().find(item => item.id === anchor);
        return slot ? slot.x + Math.floor(slot.width / 2)
            : this._hello.width - BUTTON_SIZES.normal / 2;
    }

    _sliderPlateX(target) {
        const close = this._anchorCenter(`strip-${target}`);
        return Math.max(this._left() + EDGE_GAP, close - SLIDER_CLOSE_OFFSET - SLIDER_PLATE);
    }

    _sliderBounds(target = this._sliderTarget() ?? 'brightness') {
        const plate = this._sliderPlateX(target);
        return {
            x: plate + SLIDER_TRACK_START - SLIDER_KNOB / 2,
            width: SLIDER_TRACK_END - SLIDER_TRACK_START + SLIDER_KNOB,
        };
    }

    _render() {
        if (!this._hello)
            return;
        let items;
        const style = this._settings.get_string('notification-style');
        const current = this._notifications.current;
        if (this._cleaning.active)
            items = this._cleaningScene();
        else if (current && style === 'fullwidth' && !this._sliderTarget())
            items = this._fullwidthNotification(current);
        else if (this._mode === 'expanded')
            items = this._expanded();
        else if (this._sliderTarget())
            items = this._slider(this._sliderTarget());
        else if (this._mode === 'fkeys')
            items = this._functionKeys(current && style === 'banner' ? current : null);
        else
            items = this._collapsed(style);
        const chargerWake = this._charger.wakePending && this._chargerFlash();
        this._charger.wakePending = false;
        const wake = (this._notifications.wakePending && style !== 'off') || chargerWake;
        this._notifications.wakePending = false;
        const message = {
            type: 'scene', items, theme: this._themeNow().wire,
            ...wake ? {wake: true} : {},
            ...this._showEscape() && !this._cleaning.active ? {} : {escape: false},
        };
        this._link.send(message);
    }

    _collapsed(notificationStyle) {
        // Coming back from a slider, its button grows back out of it.
        const back = this._previousMode?.startsWith('slider-') ? {from: 'slider-plate'} : {};
        const layout = this._collapsedLayout();
        const strip = layout.map(({id, x, width, name, draggable}, index) => ({
            id, x, width,
            ...name ? {...this._look(name), ...this._style(name)} : {symbol: 'chevron-left'},
            ...draggable ? {draggable: true, ...back} : {},
            ...joinFor(index, layout.length),
        }));
        const regionEnd = (layout[0]?.x ?? this._hello.width) - GROUP_GAP;
        return [...this._appRegion(this._left() + EDGE_GAP, regionEnd, notificationStyle), ...strip];
    }

    // Left of the strip: banner > badges + now playing.
    _appRegion(start, end, notificationStyle) {
        if (end - start < 120)
            return [];
        const current = this._notifications.current;
        if (current && notificationStyle === 'banner')
            return this._banner(current, start, end, 'notif');
        if (this._chargerFlash())
            return this._chargerItems(start, end);
        const items = [];
        let x = start;
        if (notificationStyle === 'badge') {
            this._notifications.badges.forEach((badge, i) => {
                if (x + BADGE_WIDTH > end)
                    return;
                const icon = this._appIcon(badge.source.icon, 36);
                items.push({id: `badge-${i}`, x, width: BADGE_WIDTH});
                if (icon)
                    items.push({id: `badge-${i}-icon`, x: x + 12, width: 44, kind: 'label', style: 'none', tile: icon});
                const count = this._text(String(badge.notifications.size), {weight: 'bold', color: this._themeNow().accent});
                if (count)
                    items.push({id: `badge-${i}-count`, x: x + 62, width: Math.min(36, count.width), kind: 'label', style: 'none', tile: count.key});
                x += BADGE_WIDTH + EDGE_GAP;
            });
            if (items.length)
                x += GROUP_GAP - EDGE_GAP;
        }
        if (this._settings.get_boolean('now-playing'))
            items.push(...this._nowPlayingItems(x, end));
        return items;
    }

    _nowPlayingItems(start, end) {
        const active = this._nowPlaying.active;
        if (!active || end - start < MIN_NOW_PLAYING)
            return [];
        const buttons = ['previous', 'play-pause', 'next'];
        const infoEnd = end - buttons.length * MEDIA_BUTTON - (buttons.length - 1) * DIVIDER - EDGE_GAP;
        const items = [{id: 'np-info', x: start, width: infoEnd - start, kind: 'label'}];
        const label = active.artist ? `${active.title}  ·  ${active.artist}` : active.title;
        const text = this._text(label, {maxWidth: infoEnd - start - 28});
        if (text)
            items.push({id: 'np-text', x: start + 14, width: text.width, kind: 'label', style: 'none', tile: text.key});
        let x = infoEnd + EDGE_GAP;
        buttons.forEach((name, index) => {
            items.push({id: `np-${name}`, x, width: MEDIA_BUTTON, ...this._look(name), ...joinFor(index, buttons.length)});
            x += MEDIA_BUTTON + DIVIDER;
        });
        return items;
    }

    _chargerFlash() {
        return this._charger.flash && this._settings.get_boolean('charger-flash');
    }

    // [🔋  Charging · 73 %]  (or "Charged · 100 %")
    _chargerItems(start, end) {
        const {percent, state, iconName} = this._charger.flash;
        const items = [];
        const text = this._text(`${state === 4 ? 'Charged' : 'Charging'}  ·  ${percent} %`,
            {size: TEXT_SIZE + 2, weight: 'bold'});
        const iconWidth = 48;
        const width = Math.min(end - start, (text?.width ?? 0) + iconWidth + 44);
        items.push({id: 'charger', x: start, width, kind: 'label'});
        let x = start + 14;
        const look = this._icons.resolve({icon: iconName}, ICON_SIZE);
        const tile = look?.path
            ? this._tiles.icon(look.path, ICON_SIZE, look.symbolic ? this._themeNow().accent : null)
            : null;
        if (tile)
            items.push({id: 'charger-icon', x, width: iconWidth, kind: 'label', style: 'none', tile});
        else if (look?.symbol)
            items.push({id: 'charger-icon', x, width: iconWidth, kind: 'label', style: 'none', symbol: look.symbol});
        x += iconWidth + 8;
        if (text)
            items.push({id: 'charger-text', x, width: text.width, kind: 'label', style: 'none', tile: text.key});
        return items;
    }

    _appIcon(gicon, size) {
        const path = this._icons.lookupGicon(gicon, size);
        return path ? this._tiles.icon(path, size, null) : null;
    }

    // [icon  Title  body text …                ] (×)
    _banner(current, start, end, id, size = TEXT_SIZE) {
        const {notification, source} = current;
        const plateEnd = end - NOTIFICATION_CLOSE - EDGE_GAP;
        const items = [{id, x: start, width: plateEnd - start}];
        let x = start + 12;
        const icon = this._appIcon(notification.gicon ?? source.icon, APP_ICON_SIZE);
        if (icon) {
            items.push({id: `${id}-icon`, x, width: 48, kind: 'label', style: 'none', tile: icon});
            x += 56;
        }
        const title = plainText(notification.title || source.title || '');
        const titleTile = title ? this._text(title, {size, weight: 'bold', maxWidth: Math.max(60, Math.floor((plateEnd - x) * 0.5))}) : null;
        if (titleTile) {
            items.push({id: `${id}-title`, x, width: titleTile.width, kind: 'label', style: 'none', tile: titleTile.key});
            x += titleTile.width + 16;
        }
        const body = this._settings.get_boolean('notification-body') ? plainText(notification.body ?? '') : '';
        if (body && plateEnd - x > 60) {
            const bodyTile = this._text(body, {size, maxWidth: plateEnd - x - 12, color: this._themeNow().dim});
            if (bodyTile)
                items.push({id: `${id}-body`, x, width: bodyTile.width, kind: 'label', style: 'none', tile: bodyTile.key});
        }
        items.push({id: `${id}-close`, x: end - NOTIFICATION_CLOSE, width: NOTIFICATION_CLOSE, style: 'circle', symbol: 'close'});
        return items;
    }

    _fullwidthNotification(current) {
        return this._banner(current, this._left() + EDGE_GAP, this._hello.width - EDGE_GAP, 'notif', TEXT_SIZE + 2);
    }

    _functionKeys(banner) {
        const left = this._left() + EDGE_GAP;
        const chevronX = this._hello.width - STRIP_CHEVRON;
        const end = chevronX - GROUP_GAP;
        const items = [];
        if (banner) {
            items.push(...this._banner(banner, left, end, 'notif'));
        } else {
            const gap = 8;
            const width = Math.floor((end - left - 11 * gap) / 12);
            for (let n = 1; n <= 12; n++) {
                const x = left + (n - 1) * (width + gap);
                const label = this._text(`F${n}`);
                items.push({id: `fkey-${n}`, x, width, ...label ? {tile: label.key} : {}});
            }
        }
        items.push({id: 'fkeys-strip', x: chevronX, width: STRIP_CHEVRON, symbol: 'chevron-left'});
        return items;
    }

    _expanded() {
        const {width} = this._hello;
        const left = this._left();
        const s = this._system;
        const groups = [
            s.hasBrightness ? [['brightness-down', true], ['brightness-up', true]] : [],
            [['overview']],
            [['apps']],
            [['keyboard-down', true], ['keyboard-up', true]],
            [['previous'], ['play-pause'], ['next']],
            s.hasVolume ? [['mute'], ['volume-down', true], ['volume-up', true]] : [],
        ].filter(group => group.length);
        const count = groups.reduce((n, group) => n + group.length, 0);
        const start = left + EDGE_GAP;
        const first = start + CLOSE_ZONE + EDGE_GAP;
        const gaps = (groups.length - 1) * GROUP_GAP + (count - groups.length) * DIVIDER;
        const buttonWidth = Math.floor((width - first - gaps) / count);
        const items = [{id: 'close', x: start, width: CLOSE_ZONE, style: 'circle', symbol: 'close'}];
        let x = first;
        for (const group of groups) {
            group.forEach(([name, repeat = false], index) => {
                items.push({
                    id: name, x, width: buttonWidth, repeat,
                    ...this._look(name), ...this._style(name),
                    ...joinFor(index, group.length),
                });
                x += buttonWidth + DIVIDER;
            });
            x += GROUP_GAP - DIVIDER;
        }
        return items;
    }

    // [☀ ━━━●━━━ ☀] ⓧ  growing out of the tapped strip button, the close
    // disc in its place, as on macOS.
    _slider(target) {
        const {height} = this._hello;
        const anchor = `strip-${target}`;
        const plate = this._sliderPlateX(target);
        const bounds = this._sliderBounds(target);
        const [low, high] = target === 'brightness'
            ? ['brightness-down', 'brightness-up']
            : ['volume-down', 'volume-up'];
        const icon = (id, center, name) => ({
            id, x: plate + center - height / 2, width: height,
            kind: 'label', style: 'none', ...this._look(name), from: anchor,
        });
        const close = this._anchorCenter(anchor);
        return [
            {id: 'slider-plate', x: plate, width: SLIDER_PLATE, kind: 'label', from: anchor},
            icon('slider-low', SLIDER_LOW_ICON, low),
            {
                id: 'slider', x: bounds.x, width: bounds.width, kind: 'slider',
                value: Math.round(this._level(target) * 1000), from: anchor,
            },
            icon('slider-high', SLIDER_HIGH_ICON, high),
            {
                id: 'close', x: close - CLOSE_ZONE / 2, width: CLOSE_ZONE,
                style: 'circle', symbol: 'close',
            },
        ];
    }
}

// Segments of one container: square corners and a divider where joined.
function joinFor(index, count) {
    if (count < 2)
        return {};
    if (index === 0)
        return {join: 'right'};
    if (index === count - 1)
        return {join: 'left'};
    return {join: 'both'};
}

// Notification text may carry Pango markup; the Touch Bar shows plain text.
function plainText(text) {
    return text.replace(/<[^>]*>/g, '')
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'").replace(/&amp;/g, '&')
        .replace(/\s+/g, ' ').trim();
}
