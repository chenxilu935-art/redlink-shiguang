/* Isolated contract tests: no account, real Vault writes, browser or network. */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const { test } = require('node:test');
const pluginDir = process.env.REDLINK_PLUGIN_DIR || path.resolve(__dirname, '../redlink');
const ID = '1234567890abcdef12345678';

function memoryVault(initial = {}) {
  const files = new Map(Object.entries(initial));
  const dirs = new Set(['']);
  const writes = [];
  const file = p => ({ path: p, extension: path.posix.extname(p).slice(1), basename: path.posix.basename(p, path.posix.extname(p)) });
  const vault = {
    adapter: {
      exists: async p => files.has(p) || dirs.has(p),
      read: async p => { if (!files.has(p)) throw Error('missing mock file'); return files.get(p); },
      write: async (p, value) => { files.set(p, value); writes.push({ p, binary: false }); },
      readBinary: async p => files.get(p),
      writeBinary: async (p, value) => { files.set(p, value); writes.push({ p, binary: true }); },
      mkdir: async p => dirs.add(p),
    },
    getMarkdownFiles: () => [...files.keys()].filter(p => p.endsWith('.md')).map(file),
    getFiles: () => [...files.keys()].map(file),
    getAbstractFileByPath: p => files.has(p) ? file(p) : null,
    read: async f => files.get(f.path),
    cachedRead: async f => files.get(f.path),
    create: async (p, value) => { files.set(p, value); writes.push({ p, binary: false }); return file(p); },
    createFolder: async p => dirs.add(p),
  };
  return { vault, files, writes, dirs };
}

function loadPlugin({ obsidianEvaluator = true, prefix = '', obsidianOverrides = {} } = {}) {
  let lifecycle = { signInit: 0, signDestroy: 0, network: 0, intervals: 0, saves: 0, hostFsCalls: 0, logs: [] };
  class Plugin {
    constructor(app = {}, manifest = {}) { this.app = app; this.manifest = manifest; this.commands = []; }
    async loadData() { return {}; }
    async saveData() { lifecycle.saves++; }
    addRibbonIcon() {}
    addCommand(command) { this.commands.push(command); }
    addSettingTab() {}
    registerInterval() {}
  }
  class View { constructor(app, plugin) { this.app = app; this.plugin = plugin; } }
  const obsidian = {
    Plugin, Modal: View, PluginSettingTab: View, Setting: View,
    Notice: class {}, TFile: class {}, TFolder: class {}, addIcon() {},
    normalizePath: p => p.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/$/, ''),
    requestUrl: async () => { lifecycle.network++; throw Error('Unexpected network'); },
    ...obsidianOverrides,
  };
  const fsMock = new Proxy({}, { get: (_, key) => (...args) => {
    lifecycle.hostFsCalls++; if (key === 'appendFileSync' || key === 'writeFileSync') lifecycle.logs.push(String(args[1]));
    if (key === 'readdirSync') return [];
    if (key === 'existsSync') return true;
    return undefined;
  } });
  const contexts = new Map();
  function load(filename, instrument = '') {
    if (contexts.has(filename)) return contexts.get(filename).exports;
    const module = { exports: {} };
    contexts.set(filename, module);
    const context = vm.createContext({
      module, exports: module.exports,
      ...(!obsidianEvaluator ? { __dirname: path.dirname(filename), __filename: filename } : {}),
      Buffer, Uint8Array, ArrayBuffer, URL, URLSearchParams, TextEncoder, TextDecoder,
      console: { log() {}, warn() {}, error() {} },
      setTimeout: () => 1, clearTimeout() {}, setInterval: () => { lifecycle.intervals++; return 1; }, clearInterval() {},
      window: { setInterval: () => { lifecycle.intervals++; return 1; }, clearInterval() {} },
      require(name) {
        if (name === 'obsidian') return obsidian;
        if (name === 'fs' || name === 'node:fs') return fsMock;
        if (name === 'os' || name === 'node:os') return { homedir: () => 'D:/mock-redlink-home' };
        if (name === 'path' || name === 'node:path') return path;
        if (name === 'crypto' || name === 'node:crypto') return require('node:crypto');
        if (name === 'electron') return {};
        // Obsidian's host require does not resolve siblings relative to plugin main.js.
        if (name.startsWith('./')) {
          if (obsidianEvaluator) throw Error('Obsidian host require cannot resolve plugin-relative module: ' + name);
          return load(path.resolve(path.dirname(filename), name));
        }
        throw Error('Unexpected module: ' + name);
      },
    });
    vm.runInContext(prefix + fs.readFileSync(filename, 'utf8') + instrument, context, { filename });
    return module.exports;
  }
  const exported = load(path.join(pluginDir, 'main.js'), '\nmodule.exports.__test = { Writer: kt, SignManager: vt, Api: mt, normalizeNote: at };');
  exported.__test.SignManager.prototype.init = function () { lifecycle.signInit++; };
  exported.__test.SignManager.prototype.destroy = function () { lifecycle.signDestroy++; };
  return { ...exported.__test, Plugin: exported.default, lifecycle, load };
}

function note(overrides = {}) {
  return {
    id: ID, title: 'Synthetic note', desc: 'Synthetic body stays unchanged.', type: 'normal',
    author: { nickname: 'Synthetic author', userId: 'mock-author' }, xsecToken: 'synthetic-token',
    imageList: [{ url: 'https://example.invalid/first.webp' }, { url: 'https://example.invalid/second.png' }],
    tagList: [{ name: 'original-tag' }], time: 1700000000000,
    interactInfo: { likedCount: '1', commentCount: '2' }, ...overrides,
  };
}

function webp() { return Uint8Array.from([82,73,70,70,0,0,0,0,87,69,66,80,1,2,3,4]).buffer; }
function png() { return Uint8Array.from([137,80,78,71,13,10,26,10,0,0,0,0,1]).buffer; }
function mp4() { const x = new Uint8Array(2048); x.set([0,0,0,24,102,116,121,112]); return x.buffer; }


module.exports = { memoryVault, loadPlugin, note, webp, png, mp4, ID };
