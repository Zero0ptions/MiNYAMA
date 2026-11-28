'use strict';

/*
 * Glassy Background — an Obsidian plugin.
 *
 * Puts a blurred wallpaper behind the whole app and makes the panes
 * translucent so it shows through. By default the wallpaper is Omarchy's
 * current background, re-read automatically when it changes.
 *
 * Plain CommonJS so it runs without a build step.
 */

const {
  Plugin,
  PluginSettingTab,
  Setting,
  Notice,
  FileSystemAdapter,
  debounce,
} = require('obsidian');
const fs = require('fs');
const path = require('path');
const os = require('os');

const OMARCHY_BG = path.join(os.homedir(), '.local', 'state', 'omarchy', 'current', 'background');
const POLL_MS = 3000;

const MIME = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
};

// Theme colours we make translucent. Their real values are captured from the
// active theme so the glass keeps the theme's tint.
const CAPTURED_VARS = [
  'background-primary',
  'background-primary-alt',
  'background-secondary',
  'background-secondary-alt',
  'titlebar-background',
  'titlebar-background-focused',
  'tab-container-background',
  'ribbon-background',
  'ribbon-background-collapsed',
  'status-bar-background',
];

const DEFAULTS = {
  enabled: true,
  source: 'omarchy', // 'omarchy' | 'custom'
  customPath: '',
  blur: 24, // px
  panelOpacity: 55, // % of theme colour kept in panes
  brightness: 70, // % wallpaper brightness
  glassPopups: true, // frosted menus, modals, popovers
};

module.exports = class GlassyBackgroundPlugin extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULTS, await this.loadData());
    this.layerEl = null;
    this.objectUrl = null;
    this.loadedKey = null;
    this.lastError = null;
    this.busy = false;

    this.persist = debounce(() => this.saveData(this.settings), 500, true);

    this.addSettingTab(new GlassySettingTab(this.app, this));

    this.addCommand({
      id: 'toggle',
      name: 'Toggle glassy background',
      callback: () => {
        this.settings.enabled = !this.settings.enabled;
        this.saveSettings();
      },
    });

    this.addCommand({
      id: 'reload-image',
      name: 'Reload background image',
      callback: async () => {
        this.loadedKey = null;
        await this.apply();
      },
    });

    // Theme or snippet changed: re-read the theme's colours.
    this.registerEvent(
      this.app.workspace.on('css-change', () => {
        if (this.isActive()) this.captureThemeColors();
      })
    );

    // Pick up wallpaper changes (Omarchy swaps the symlink on theme change).
    this.registerInterval(
      window.setInterval(async () => {
        if (!this.settings.enabled || this.busy) return;
        this.busy = true;
        try {
          await this.apply();
        } finally {
          this.busy = false;
        }
      }, POLL_MS)
    );

    this.app.workspace.onLayoutReady(() => this.apply());
  }

  onunload() {
    this.teardown();
  }

  isActive() {
    return document.body.classList.contains('glassy-bg');
  }

  saveSettings() {
    this.persist();
    return this.apply();
  }

  resolveImagePath() {
    if (this.settings.source === 'omarchy') return OMARCHY_BG;

    const raw = (this.settings.customPath || '').trim();
    if (!raw) return null;

    const expanded = raw.startsWith('~') ? path.join(os.homedir(), raw.slice(1)) : raw;
    if (path.isAbsolute(expanded)) return expanded;

    const adapter = this.app.vault.adapter;
    if (adapter instanceof FileSystemAdapter) return path.join(adapter.getBasePath(), expanded);
    return null;
  }

  async apply() {
    if (!this.settings.enabled) {
      this.teardown();
      return;
    }

    const ok = await this.refreshImage();
    if (!ok) {
      // Keep the current image if one is already shown (e.g. the wallpaper
      // symlink is mid-swap); only drop the effect if nothing ever loaded.
      if (!this.objectUrl) this.teardown();
      return;
    }

    const style = document.body.style;
    style.setProperty('--glassy-blur', `${this.settings.blur}px`);
    style.setProperty('--glassy-panel-opacity', `${this.settings.panelOpacity}%`);
    style.setProperty('--glassy-brightness', String(this.settings.brightness / 100));

    if (!this.isActive()) {
      this.captureThemeColors();
      document.body.classList.add('glassy-bg');
    }
    document.body.classList.toggle('glassy-bg-popups', !!this.settings.glassPopups);
  }

  /** Load the image if it changed. Returns true when an image is in place. */
  async refreshImage() {
    const file = this.resolveImagePath();
    if (!file) return this.fail('No background image set. Choose one in Settings → Glassy Background.');

    let real;
    let stat;
    try {
      real = await fs.promises.realpath(file);
      stat = await fs.promises.stat(real);
    } catch (e) {
      return this.fail(`Background image not found: ${file}`);
    }

    const key = `${real}:${stat.mtimeMs}:${stat.size}`;
    if (key === this.loadedKey && this.objectUrl) return true;

    let data;
    try {
      data = await fs.promises.readFile(real);
    } catch (e) {
      return this.fail(`Could not read background image: ${e.message}`);
    }

    const type = MIME[path.extname(real).toLowerCase()] || 'image/jpeg';
    const url = URL.createObjectURL(new Blob([data], { type }));

    this.ensureLayer().style.backgroundImage = `url("${url}")`;
    if (this.objectUrl) URL.revokeObjectURL(this.objectUrl);
    this.objectUrl = url;
    this.loadedKey = key;
    this.lastError = null;
    return true;
  }

  fail(message) {
    if (message !== this.lastError) {
      new Notice(`Glassy Background: ${message}`);
      this.lastError = message;
    }
    return false;
  }

  ensureLayer() {
    if (!this.layerEl || !this.layerEl.isConnected) {
      this.layerEl = document.createElement('div');
      this.layerEl.className = 'glassy-bg-layer';
      document.body.prepend(this.layerEl);
    }
    return this.layerEl;
  }

  /** Read the theme's own colours (with our overrides switched off). */
  captureThemeColors() {
    const body = document.body;
    const wasActive = this.isActive();
    if (wasActive) body.classList.remove('glassy-bg');

    const computed = getComputedStyle(body);
    for (const name of CAPTURED_VARS) {
      const value = computed.getPropertyValue(`--${name}`).trim();
      if (value) body.style.setProperty(`--glassy-src-${name}`, value);
      else body.style.removeProperty(`--glassy-src-${name}`);
    }

    if (wasActive) body.classList.add('glassy-bg');
  }

  teardown() {
    const body = document.body;
    body.classList.remove('glassy-bg', 'glassy-bg-popups');
    for (const name of CAPTURED_VARS) body.style.removeProperty(`--glassy-src-${name}`);
    ['--glassy-blur', '--glassy-panel-opacity', '--glassy-brightness'].forEach((p) =>
      body.style.removeProperty(p)
    );

    if (this.layerEl) this.layerEl.remove();
    this.layerEl = null;
    if (this.objectUrl) URL.revokeObjectURL(this.objectUrl);
    this.objectUrl = null;
    this.loadedKey = null;
  }
};

class GlassySettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
    this.savePathLater = debounce(() => this.plugin.saveSettings(), 800, true);
  }

  display() {
    const { containerEl } = this;
    const s = this.plugin.settings;
    containerEl.empty();

    new Setting(containerEl)
      .setName('Enable glassy background')
      .addToggle((t) =>
        t.setValue(s.enabled).onChange((v) => {
          s.enabled = v;
          this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName('Image source')
      .setDesc('Follow the current Omarchy wallpaper, or use an image of your own.')
      .addDropdown((d) =>
        d
          .addOption('omarchy', 'Omarchy wallpaper (follows theme changes)')
          .addOption('custom', 'Custom image')
          .setValue(s.source)
          .onChange((v) => {
            s.source = v;
            this.plugin.saveSettings();
            this.display();
          })
      );

    if (s.source === 'custom') {
      new Setting(containerEl)
        .setName('Image path')
        .setDesc('An absolute path, a ~/ path, or a path relative to the vault root.')
        .addText((t) =>
          t
            .setPlaceholder('~/Pictures/wallpaper.jpg')
            .setValue(s.customPath)
            .onChange((v) => {
              s.customPath = v;
              this.savePathLater();
            })
        );
    }

    new Setting(containerEl)
      .setName('Blur')
      .setDesc('How frosted the wallpaper looks (px).')
      .addSlider((sl) =>
        sl
          .setLimits(0, 60, 1)
          .setValue(s.blur)
          .setDynamicTooltip()
          .onChange((v) => {
            s.blur = v;
            this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName('Pane opacity')
      .setDesc('How much of the theme colour the panes keep. Lower is more see-through.')
      .addSlider((sl) =>
        sl
          .setLimits(0, 100, 5)
          .setValue(s.panelOpacity)
          .setDynamicTooltip()
          .onChange((v) => {
            s.panelOpacity = v;
            this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName('Wallpaper brightness')
      .setDesc('Dim the wallpaper to keep text readable.')
      .addSlider((sl) =>
        sl
          .setLimits(20, 100, 5)
          .setValue(s.brightness)
          .setDynamicTooltip()
          .onChange((v) => {
            s.brightness = v;
            this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName('Frosted menus and pop-ups')
      .setDesc('Blur whatever is behind menus, modals, the command palette and hover previews.')
      .addToggle((t) =>
        t.setValue(s.glassPopups).onChange((v) => {
          s.glassPopups = v;
          this.plugin.saveSettings();
        })
      );
  }
}
