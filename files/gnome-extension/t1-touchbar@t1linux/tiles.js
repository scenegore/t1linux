// Renders Touch Bar tiles (icons and text) and sends each tile to
// the renderer once per connection. Tiles are straight-alpha RGBA, tightly
// packed, base64 in JSON.
//
// GJS cannot read pixels out of a Cairo surface, so text goes Cairo -> PNG
// in the runtime dir -> GdkPixbuf -> bytes. Only done when a new text tile
// is needed; results are cached.

import Cairo from 'cairo';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import GdkPixbuf from 'gi://GdkPixbuf';
import Pango from 'gi://Pango';
import PangoCairo from 'gi://PangoCairo';

const MAX_CACHED_TEXT = 200;

// Packs a pixbuf into tight RGBA. `tint` replaces RGB (for symbolic icons).
function pixbufToTile(pixbuf, tint) {
    if (!pixbuf.get_has_alpha())
        pixbuf = pixbuf.add_alpha(false, 0, 0, 0);
    const width = pixbuf.get_width();
    const height = pixbuf.get_height();
    const stride = pixbuf.get_rowstride();
    const source = pixbuf.read_pixel_bytes().toArray();
    const out = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const s = y * stride + x * 4;
            const d = (y * width + x) * 4;
            if (tint) {
                out[d] = tint[0];
                out[d + 1] = tint[1];
                out[d + 2] = tint[2];
            } else {
                out[d] = source[s];
                out[d + 1] = source[s + 1];
                out[d + 2] = source[s + 2];
            }
            out[d + 3] = source[s + 3];
        }
    }
    return {width, height, rgba: GLib.base64_encode(out)};
}

export class Tiles {
    constructor(link) {
        this._link = link;
        this._cache = new Map();
        this._sent = new Set();
        this._iconPaths = new Map();
        this._textKeys = [];
        this._family = 'Adwaita Sans';
        try {
            const font = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'}).get_string('font-name');
            this._family = Pango.FontDescription.from_string(font).get_family() ?? this._family;
        } catch (e) {
            // Keep the default family.
        }
        this._pngPath = GLib.build_filenamev([GLib.get_user_runtime_dir(), 't1bridge', 'text-tile.png']);
    }

    // Called after every (re)connect: the renderer's cache is empty.
    reset() {
        this._sent.clear();
    }

    // An icon file at `size` px. `tint` (RGB) recolours a symbolic icon;
    // null keeps a full-colour icon's own colours.
    icon(path, size = 36, tint = null) {
        const key = `i:${GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, path, -1).slice(0, 16)}:${size}:${tint?.join(',') ?? 'c'}`;
        return this._ensure(key, () => {
            const pixbuf = GdkPixbuf.Pixbuf.new_from_file_at_scale(path, size, size, true);
            return pixbufToTile(pixbuf, tint);
        });
    }

    // Pixel width of a tile this object rendered (0 if unknown).
    width(key) {
        return this._cache.get(key)?.width ?? 0;
    }

    // One line of text, `maxWidth` px at most (ellipsized). Font follows the
    // GNOME interface font family.
    text(string, {size = 20, maxWidth = 600, weight = 'normal', color = [242, 242, 242]} = {}) {
        const full = `${size}:${maxWidth}:${weight}:${color.join(',')}:${string}`;
        const key = `t:${GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, full, -1).slice(0, 24)}`;
        const result = this._ensure(key, () => this._renderText(string, size, maxWidth, weight, color));
        if (result && !this._textKeys.includes(key)) {
            this._textKeys.push(key);
            this._evictText();
        }
        return result;
    }

    _evictText() {
        const forget = [];
        while (this._textKeys.length > MAX_CACHED_TEXT) {
            const key = this._textKeys.shift();
            this._cache.delete(key);
            if (this._sent.delete(key))
                forget.push(key);
        }
        if (forget.length)
            this._link.send({type: 'forget', keys: forget});
    }

    _renderText(string, size, maxWidth, weight, color) {
        const measure = new Cairo.ImageSurface(Cairo.Format.ARGB32, 1, 1);
        const measureCr = new Cairo.Context(measure);
        const layout = PangoCairo.create_layout(measureCr);
        const font = Pango.FontDescription.from_string(`${this._family} ${weight === 'bold' ? 'Bold ' : ''}${size}px`);
        layout.set_font_description(font);
        layout.set_ellipsize(Pango.EllipsizeMode.END);
        layout.set_width(maxWidth * Pango.SCALE);
        layout.set_single_paragraph_mode(true);
        layout.set_text(string, -1);
        const [, logical] = layout.get_pixel_extents();
        const width = Math.max(1, Math.min(maxWidth, logical.width));
        const height = Math.max(1, logical.height);
        measureCr.$dispose();

        const surface = new Cairo.ImageSurface(Cairo.Format.ARGB32, width, height);
        const cr = new Cairo.Context(surface);
        cr.setSourceRGBA(color[0] / 255, color[1] / 255, color[2] / 255, 1);
        cr.moveTo(-logical.x, -logical.y);
        PangoCairo.update_layout(cr, layout);
        PangoCairo.show_layout(cr, layout);
        surface.flush();
        surface.writeToPNG(this._pngPath);
        cr.$dispose();
        const pixbuf = GdkPixbuf.Pixbuf.new_from_file(this._pngPath);
        return pixbufToTile(pixbuf, null);
    }

    _ensure(key, make) {
        if (!this._cache.has(key)) {
            let tile = null;
            try {
                tile = make();
            } catch (e) {
                logError(e, `t1-touchbar: cannot render tile ${key}`);
            }
            if (!tile)
                return null;
            this._cache.set(key, tile);
        }
        if (!this._sent.has(key)) {
            const tile = this._cache.get(key);
            this._link.send({type: 'tile', key, width: tile.width, height: tile.height, rgba: tile.rgba});
            this._sent.add(key);
        }
        return key;
    }
}
