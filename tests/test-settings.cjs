'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { install } = require('../redlink-shiguang/inbox.cjs');

function setup() {
  const notices = [];
  const loginTabs = [];
  const container = {
    rows: [], elements: [],
    empty() { this.rows = []; this.elements = []; },
    createEl(tag, attributes) { this.elements.push({ tag, ...attributes }); }
  };
  class Setting {
    constructor(target) { this.row = { name: '', desc: '', buttons: [] }; target.rows.push(this.row); }
    setName(name) { this.row.name = name; return this; }
    setDesc(desc) { this.row.desc = desc; return this; }
    addButton(configure) {
      const control = {
        setButtonText(text) { this.text = text; return this; },
        onClick(callback) { this.click = callback; return this; }
      };
      configure(control);
      this.row.buttons.push(control);
      return this;
    }
  }
  class PluginSettingTab {
    constructor(app, plugin) { this.app = app; this.plugin = plugin; this.containerEl = container; }
  }
  class LoginSettings {
    constructor() { loginTabs.push(this); }
    async openLogin() { return undefined; }
  }
  class Plugin {
    constructor() { this.app = { vault: {} }; this.commands = []; this.tabs = []; this.saved = 0; }
    async loadSettings() { this.settings = { cookies: '', rootFolder: 'Previous/Location' }; }
    addCommand(command) { this.commands.push(command); }
    addSettingTab(tab) { this.tabs.push(tab); }
    onunload() {}
  }
  class Service {}
  const obsidian = {
    PluginSettingTab, Setting,
    Notice: class {
      constructor(message) { notices.push(message); }
      hide() {}
    }
  };
  install(Plugin, obsidian, Service, Service, Service, LoginSettings);
  return { plugin: new Plugin(), container, notices, loginTabs };
}

test('register a native tab without network or writes and render no credentials', async () => {
  const { plugin, container, loginTabs } = setup();
  await plugin.onload();
  assert.equal(plugin.tabs.length, 1);
  const tab = plugin.tabs[0];
  tab.display();
  const account = () => container.rows.find(row => row.name === '小红书账号');
  assert.match(account().desc, /尚未登录/);
  assert.equal(account().buttons[0].text, '登录小红书');
  assert.equal(container.rows.find(row => row.name === '收藏目录').desc, '小红书raw/RedNote');
  assert.match(container.rows.find(row => row.name === '获取新收藏').desc, /20/);
  assert.match(container.rows.find(row => row.name === '媒体下载方式').desc, /主动补取/);
  await account().buttons[0].click();
  assert.equal(loginTabs.length, 1);
  plugin.settings.cookies = 'FIXTURE_PRIVATE_COOKIE';
  loginTabs[0].display();
  assert.match(account().desc, /已保存登录信息/);
  assert.equal(account().buttons[0].text, '重新登录小红书');
  assert.equal(JSON.stringify(container.rows).includes('FIXTURE_PRIVATE_COOKIE'), false);
  assert.equal(plugin.saved, 0);
});

test('native tab uses the same action callbacks as the existing commands and retains login guard', async () => {
  const { plugin, container, notices, loginTabs } = setup();
  await plugin.onload();
  plugin.tabs[0].display();
  for (const [name, id] of [
    ['获取新收藏', 'collect-new-favorites'],
    ['当前文章媒体', 'recover-article-media'],
    ['小红书账号', 'login']
  ]) {
    assert.equal(container.rows.find(row => row.name === name).buttons[0].click,
      plugin.commands.find(command => command.id === id).callback);
  }
  plugin._inboxRunning = true;
  await container.rows.find(row => row.name === '小红书账号').buttons[0].click();
  assert.equal(loginTabs.length, 0);
  assert.match(notices.at(-1), /等待当前任务结束/);
});
