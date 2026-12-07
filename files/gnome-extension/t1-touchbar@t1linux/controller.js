// Touch Bar layout logic, macOS style:
//
//   [Esc] [ app region ...................... ] [‹][☀][🔊][🔇]   collapsed strip
//   [Esc] [×][☀-][☀+] [▦][⊞] [⌨-][⌨+] [⏮][⏯][⏭] [🔇][🔉][🔊]       expanded strip
//   [Esc] [×][☀][━━━━━━━━━━━━●━━━━━━━━━━━━━━━━][☀]                slider
//
// Esc and the Fn row belong to the renderer; everything right of Esc is ours.
// With show-escape off (preferences) the scene says escape:false and the
// whole bar is ours; Fn still shows the renderer's Esc + F1-F12 row.
// Tap ☀ or 🔊 to open its slider; press and slide on it to adjust directly
// (the slider shows while the finger is down and closes after release).
//
// Glyphs are the renderer's built-in macOS-style vector symbols, and the
// renderer animates every change of scene (items are matched by id; `from`
// names the item a new one grows out of). The renderer draws this same
// layout itself when no client is connected (login screen): the constants
// below mirror local_strip.rs in t1bridge, keep the two in step.

import GLib from 'gi://GLib';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {FingerprintRecovery} from './fingerprint.js';
import {applyKeyboard} from './keyboard.js';
import {Presence} from './presence.js';
import {SceneLink} from './link.js';
import {Tiles} from './tiles.js';
import {MediaControls, SystemControls} from './system.js';

// Measured on a native macOS Touch Bar rendering (px at 60 px height).
const DIVIDER = 4;
const GROUP_GAP = 32;
const EDGE_GAP = 8;
const STRIP_CHEVRON = 30;
const STRIP_BUTTON = 140;
const CLOSE_ZONE = 84;
const SLIDER_PLATE = 678;
const SLIDER_CLOSE_OFFSET = 70;
const SLIDER_LOW_ICON = 68;
const SLIDER_TRACK_START = 149;
const SLIDER_TRACK_END = 532;
const SLIDER_HIGH_ICON = 610;
const SLIDER_KNOB = 28;

const TAPPED_SLIDER_TIMEOUT_MS = 5000;
const DRAGGED_SLIDER_TIMEOUT_MS = 700;
const EXPANDED_TIMEOUT_MS = 30000;
const RENDER_COALESCE_MS = 16;

export class Controller {
    constructor(settings) {
        // An extension.js cached from before settings existed passes none.
        this._settings = settings ?? Extension.lookupByUUID('t1-touchbar@t1linux')
            .getSettings('org.gnome.shell.extensions.t1-touchbar');
        this._settingsId = 0;
        this._keyboardIds = [];
        this._hello = null;
        this._mode = 'collapsed';
        this._previousMode = 'collapsed';
        this._timeoutId = 0;
        this._renderId = 0;
        this._drag = null;
        this._link = new SceneLink({
            onHello: hello => this._onHello(hello),
            onEvent: event => this._onEvent(event),
            onDisconnect: () => {
                this._hello = null;
            },
        });
        this._tiles = new Tiles(this._link);
        this._system = new SystemControls(() => this._queueRender());
        this._media = new MediaControls();
        this._presence = new Presence(() => this._sendPresence());
        this._fingerprint = new FingerprintRecovery();
    }

    enable() {
        this._settingsId = this._settings.connect('changed::show-escape', () => this._render());
        this._keyboardIds = ['keyboard-escape', 'grave-to-lsgt'].map(key =>
            this._settings.connect(`changed::${key}`, () => this._applyKeyboard()));
        this._applyKeyboard();
        this._fingerprint.start();
        this._presence.start();
        this._link.start();
    }

    disable() {
        if (this._settingsId) {
            this._settings.disconnect(this._settingsId);
            this._settingsId = 0;
        }
        for (const id of this._keyboardIds)
            this._settings.disconnect(id);
        this._keyboardIds = [];
        this._clearTimeout();
        if (this._renderId) {
            GLib.source_remove(this._renderId);
            this._renderId = 0;
        }
        this._system.destroy();
        this._presence.stop();
        this._fingerprint.stop();
        this._link.stop();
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

    _armTimeout(timeoutMs) {
        this._clearTimeout();
        if (timeoutMs <= 0)
            return;
        this._timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, timeoutMs, () => {
            this._timeoutId = 0;
            this._previousMode = this._mode;
            this._mode = 'collapsed';
            this._drag = null;
            this._render();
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

    _onTap(id, repeat) {
        const s = this._system;
        switch (id) {
        case 'strip-expand': this._setMode('expanded', EXPANDED_TIMEOUT_MS); return;
        case 'close': this._drag = null; this._setMode('collapsed'); return;
        case 'strip-brightness': this._setMode('slider-brightness', TAPPED_SLIDER_TIMEOUT_MS); return;
        case 'strip-volume': this._setMode('slider-volume', TAPPED_SLIDER_TIMEOUT_MS); return;
        case 'mute': s.toggleMute(); break;
        case 'brightness-down': s.stepBrightness(false); break;
        case 'brightness-up': s.stepBrightness(true); break;
        case 'keyboard-down': s.stepKeyboard(false); break;
        case 'keyboard-up': s.stepKeyboard(true); break;
        case 'volume-down': s.stepVolume(false); break;
        case 'volume-up': s.stepVolume(true); break;
        case 'overview': s.toggleOverview(); break;
        case 'apps': s.showApps(); break;
        case 'media-previous': this._media.call('Previous'); break;
        case 'media-play-pause': this._media.call('PlayPause'); break;
        case 'media-next': this._media.call('Next'); break;
        default: return;
        }
        if (this._mode === 'expanded' && !repeat)
            this._armTimeout(EXPANDED_TIMEOUT_MS);
    }

    _sliderTarget() {
        if (this._mode === 'slider-brightness')
            return 'brightness';
        if (this._mode === 'slider-volume')
            return 'volume';
        return null;
    }

    _setLevel(target, value) {
        if (target === 'brightness')
            this._system.brightness = value;
        else if (target === 'volume')
            this._system.setVolume(value);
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
        this._armTimeout(event.phase === 'end' ? TAPPED_SLIDER_TIMEOUT_MS : 0);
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

    // The collapsed strip, left to right: one container at the right edge.
    _collapsedLayout() {
        const s = this._system;
        const slots = [];
        if (s.hasVolume) {
            slots.push(['mute', STRIP_BUTTON, 'speaker-mute', false]);
            slots.push(['strip-volume', STRIP_BUTTON, s.volumeSymbol(), true]);
        }
        if (s.hasBrightness)
            slots.push(['strip-brightness', STRIP_BUTTON, 'sun', true]);
        slots.push(['strip-expand', STRIP_CHEVRON, 'chevron-left', false]);
        let x = this._hello.width;
        const layout = [];
        for (const [id, width, symbol, draggable] of slots) {
            x -= width;
            layout.unshift({id, x, width, symbol, draggable});
            x -= DIVIDER;
        }
        return layout;
    }

    _anchorCenter(anchor) {
        const slot = this._collapsedLayout().find(item => item.id === anchor);
        return slot ? slot.x + Math.floor(slot.width / 2)
            : this._hello.width - STRIP_BUTTON / 2;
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
        if (this._mode === 'expanded')
            items = this._expanded();
        else if (this._sliderTarget())
            items = this._slider(this._sliderTarget());
        else
            items = this._collapsed();
        this._link.send({type: 'scene', items, ...this._showEscape() ? {} : {escape: false}});
    }

    _collapsed() {
        // Coming back from a slider, its button grows back out of it.
        const back = this._previousMode.startsWith('slider-') ? {from: 'slider-plate'} : {};
        const layout = this._collapsedLayout();
        return layout.map(({id, x, width, symbol, draggable}, index) => ({
            id, x, width, symbol,
            ...draggable ? {draggable: true, ...back} : {},
            ...joinFor(index, layout.length),
        }));
    }

    _expanded() {
        const {width} = this._hello;
        const left = this._left();
        const s = this._system;
        const groups = [
            s.hasBrightness ? [
                ['brightness-down', 'sun-small', true],
                ['brightness-up', 'sun-large', true],
            ] : [],
            [['overview', 'mission-control']],
            [['apps', 'launchpad']],
            [
                ['keyboard-down', 'keyboard-low', true],
                ['keyboard-up', 'keyboard-high', true],
            ],
            [
                ['media-previous', 'rewind'],
                ['media-play-pause', 'play-pause'],
                ['media-next', 'fast-forward'],
            ],
            s.hasVolume ? [
                ['mute', 'speaker-mute'],
                ['volume-down', 'speaker-1', true],
                ['volume-up', 'speaker-3', true],
            ] : [],
        ].filter(group => group.length);
        const count = groups.reduce((n, group) => n + group.length, 0);
        const start = left + EDGE_GAP;
        const first = start + CLOSE_ZONE + EDGE_GAP;
        const gaps = (groups.length - 1) * GROUP_GAP + (count - groups.length) * DIVIDER;
        const buttonWidth = Math.floor((width - first - gaps) / count);
        const items = [{id: 'close', x: start, width: CLOSE_ZONE, style: 'circle', symbol: 'close'}];
        let x = first;
        for (const group of groups) {
            group.forEach(([id, symbol, repeat = false], index) => {
                items.push({
                    id, x, width: buttonWidth, repeat, symbol,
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
            ? ['sun-small', 'sun-large']
            : ['speaker-1', 'speaker-3'];
        const icon = (id, center, symbol) => ({
            id, x: plate + center - height / 2, width: height,
            kind: 'label', style: 'none', symbol, from: anchor,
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
