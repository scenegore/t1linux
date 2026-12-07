// Colour themes for the Touch Bar. The renderer paints with whatever the
// scene's `theme` object says (t1bridge theme.rs: every field optional,
// "#rrggbb"); an empty object is the measured macOS look.
//
// Backgrounds stay black on purpose: the Touch Bar is an OLED panel, so
// black pixels are off (no glow at night, no battery cost).

import Gio from 'gi://Gio';

export const THEMES = {
    macos: {name: 'macOS', colors: {}},
    graphite: {
        name: 'Graphite',
        colors: {
            plate: '#2b2b2e', plate_pressed: '#4f4f55', divider: '#1d1d20',
            accent: '#8e8e93', accent_pressed: '#aeaeb2', track_fill: '#aeaeb2',
        },
        radius: 8,
    },
    oled: {
        name: 'OLED outlines',
        colors: {
            plate: '#000000', plate_pressed: '#3a3a3c', divider: '#3a3a3c',
            outline: '#5a5a5e', track: '#3a3a3c',
        },
    },
    contrast: {
        name: 'High contrast',
        colors: {
            plate: '#000000', plate_pressed: '#5a5a5a', divider: '#ffffff',
            outline: '#ffffff', glyph: '#ffffff', accent: '#ffd60a',
            accent_pressed: '#ffe55c', track: '#8a8a8a', track_fill: '#ffd60a',
            knob: '#ffffff',
        },
        radius: 6,
    },
    gnome: {name: 'GNOME (system accent)', colors: {plate: '#3a3a3a', plate_pressed: '#5e5e5e', divider: '#2a2a2a'}, radius: 12, systemAccent: true},
    nord: {
        name: 'Nord',
        colors: {
            plate: '#3b4252', plate_pressed: '#4c566a', divider: '#2e3440',
            accent: '#88c0d0', accent_pressed: '#8fbcbb', glyph: '#eceff4',
            circle: '#eceff4', circle_pressed: '#d8dee9', circle_glyph: '#2e3440',
            track: '#4c566a', track_fill: '#88c0d0', knob: '#eceff4',
        },
    },
    dracula: {
        name: 'Dracula',
        colors: {
            plate: '#44475a', plate_pressed: '#6272a4', divider: '#282a36',
            accent: '#bd93f9', accent_pressed: '#caa9fa', glyph: '#f8f8f2',
            circle: '#f8f8f2', circle_pressed: '#bfbfbf', circle_glyph: '#282a36',
            track: '#6272a4', track_fill: '#ff79c6', knob: '#f8f8f2',
        },
    },
    gruvbox: {
        name: 'Gruvbox',
        colors: {
            plate: '#3c3836', plate_pressed: '#665c54', divider: '#282828',
            accent: '#fe8019', accent_pressed: '#fe9a4a', glyph: '#ebdbb2',
            circle: '#ebdbb2', circle_pressed: '#bdae93', circle_glyph: '#282828',
            track: '#665c54', track_fill: '#fabd2f', knob: '#ebdbb2',
        },
        radius: 6,
    },
    catppuccin: {
        name: 'Catppuccin Mocha',
        colors: {
            plate: '#313244', plate_pressed: '#45475a', divider: '#1e1e2e',
            accent: '#cba6f7', accent_pressed: '#d9bdfa', glyph: '#cdd6f4',
            circle: '#cdd6f4', circle_pressed: '#a6adc8', circle_glyph: '#1e1e2e',
            track: '#45475a', track_fill: '#cba6f7', knob: '#f5e0dc',
        },
        radius: 12,
    },
};

// libadwaita's accent colours (org.gnome.desktop.interface accent-color).
const GNOME_ACCENTS = {
    blue: '#3584e4', teal: '#2190a4', green: '#3a944a', yellow: '#c88800',
    orange: '#ed5b00', red: '#e62d42', pink: '#d56199', purple: '#9141ac',
    slate: '#6f8396',
};

const CORNERS = {square: 2, rounded: 10, pill: 30};
const DEFAULT_GLYPH = '#f2f2f2';

export function hexToRgb(hex) {
    const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex ?? '');
    return m ? [1, 2, 3].map(i => parseInt(m[i], 16)) : null;
}

function rgbToHex(rgb) {
    return `#${rgb.map(c => Math.round(Math.min(255, Math.max(0, c))).toString(16).padStart(2, '0')).join('')}`;
}

function lighten(hex, amount = 0.25) {
    const rgb = hexToRgb(hex);
    return rgb ? rgbToHex(rgb.map(c => c + (255 - c) * amount)) : hex;
}

export function systemAccent() {
    try {
        const name = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'}).get_string('accent-color');
        return GNOME_ACCENTS[name] ?? GNOME_ACCENTS.blue;
    } catch (e) {
        return GNOME_ACCENTS.blue;
    }
}

// The resolved theme: `wire` goes into every scene message, `glyph` and
// `accent` (RGB arrays) tint the tiles the extension renders itself.
export function resolveTheme(settings) {
    const preset = THEMES[settings.get_string('theme')] ?? THEMES.macos;
    const colors = {...preset.colors};
    let accent = settings.get_string('accent-color');
    if (!hexToRgb(accent))
        accent = preset.systemAccent ? systemAccent() : null;
    if (accent) {
        colors.accent = accent;
        colors.accent_pressed = lighten(accent);
        colors.track_fill = accent;
    }
    const corner = settings.get_string('corner-style');
    const radius = CORNERS[corner] ?? preset.radius;
    const wire = {...colors};
    if (radius !== undefined)
        wire.radius = radius;
    return {
        wire,
        glyph: hexToRgb(colors.glyph ?? DEFAULT_GLYPH),
        accent: hexToRgb(colors.accent ?? '#0a84ff'),
        dim: hexToRgb(colors.glyph ?? DEFAULT_GLYPH).map(c => Math.round(c * 0.62)),
    };
}
