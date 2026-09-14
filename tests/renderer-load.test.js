'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

test('every renderer script referenced by index.html exists and parses with the shipped compiler', () => {
  const root = path.join(__dirname, '../src');
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const scripts = [...html.matchAll(/<script\b([^>]*)\bsrc="([^"]+)"[^>]*>/g)];
  assert.ok(scripts.length > 0, 'HTML must load the app scripts');
  const compiler = {};
  vm.createContext(compiler);
  vm.runInContext(fs.readFileSync(path.join(root, 'vendor/babel.min.js'), 'utf8'), compiler);
  let components = 0;
  for (const [, attrs, file] of scripts) {
    const source = fs.readFileSync(path.join(root, file), 'utf8');
    if (attrs.includes('text/babel')) {
      components++;
      const { code } = compiler.Babel.transform(source, {presets:['react'], filename:file});
      new vm.Script(code, {filename:file});
    } else {
      new vm.Script(source, {filename:file});
    }
  }
  assert.ok(components > 0, 'Must actually validate the React renderer');
});
