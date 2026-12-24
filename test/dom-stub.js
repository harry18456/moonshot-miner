// A small stand-in for the browser DOM, built from the real index.html, so the
// real renderer.js can run in plain Node.
//
// Building it from the page (instead of from a list of ids in the test) means
// a renamed id, a removed element or a mistyped data-i18n attribute breaks the
// tests the same way it would break the app.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');

function parseAttributes(text) {
    const attributes = {};
    for (const match of text.matchAll(/([\w:-]+)(?:\s*=\s*"([^"]*)")?/g)) {
        attributes[match[1]] = match[2] === undefined ? '' : match[2];
    }
    return attributes;
}

function datasetOf(attributes) {
    const dataset = {};
    for (const [name, value] of Object.entries(attributes)) {
        if (!name.startsWith('data-')) continue;
        dataset[name.slice(5).replace(/-([a-z])/g, (_match, letter) => letter.toUpperCase())] = value;
    }
    return dataset;
}

function createClassList(initial) {
    const names = new Set(initial.split(/\s+/).filter(Boolean));
    return {
        add: (name) => { names.add(name); },
        remove: (name) => { names.delete(name); },
        contains: (name) => names.has(name),
        toggle(name, force) {
            const on = force === undefined ? !names.has(name) : !!force;
            if (on) names.add(name);
            else names.delete(name);
            return on;
        },
        [Symbol.iterator]: () => [...names][Symbol.iterator](),
        toString: () => [...names].join(' '),
    };
}

function createElement(document, tag, attributes, text) {
    const attributeMap = new Map(Object.entries(attributes));
    const listeners = {};
    const element = {
        tagName: tag.toUpperCase(),
        id: attributes.id || '',
        textContent: text.trim(),
        value: attributes.value === undefined ? '' : attributes.value,
        checked: false,
        disabled: false,
        hidden: Object.hasOwn(attributes, 'hidden'),
        placeholder: attributes.placeholder || '',
        title: attributes.title || '',
        scrollHeight: 0,
        dataset: datasetOf(attributes),
        classList: createClassList(attributes.class || ''),
        getAttribute: (name) => (attributeMap.has(name) ? attributeMap.get(name) : null),
        setAttribute: (name, value) => { attributeMap.set(name, String(value)); },
        removeAttribute: (name) => { attributeMap.delete(name); },
        hasAttribute: (name) => attributeMap.has(name),
        addEventListener(type, listener) {
            listeners[type] = [...(listeners[type] || []), listener];
        },
        /** Fire an event and wait for async listeners to finish. */
        dispatch(type, event = {}) {
            return Promise.all((listeners[type] || []).map((listener) => listener({ type, target: element, ...event })));
        },
        focus() { document.activeElement = element; },
    };
    return element;
}

function createDocument(html) {
    const listeners = {};
    const document = { documentElement: { lang: '' }, activeElement: null };
    const elements = [];
    const withoutComments = html.replace(/<!--[\s\S]*?-->/g, '');
    for (const match of withoutComments.matchAll(/<([a-zA-Z][a-zA-Z0-9]*)\b([^>]*)>([^<]*)/g)) {
        elements.push(createElement(document, match[1], parseAttributes(match[2]), match[3]));
    }
    const html_ = elements.find((element) => element.tagName === 'HTML');
    return Object.assign(document, {
        documentElement: { lang: html_ ? html_.getAttribute('lang') || '' : '' },
        body: elements.find((element) => element.tagName === 'BODY'),
        elements,
        getElementById: (id) => elements.find((element) => element.id === id) || null,
        querySelectorAll(selector) {
            const attribute = /^\[([\w-]+)\]$/.exec(selector);
            if (!attribute) throw new Error(`dom-stub: unsupported selector ${selector}`);
            return elements.filter((element) => element.hasAttribute(attribute[1]));
        },
        addEventListener(type, listener) {
            listeners[type] = [...(listeners[type] || []), listener];
        },
        dispatch: (type, event = {}) => Promise.all((listeners[type] || []).map((listener) => listener({ type, ...event }))),
    });
}

/**
 * Load index.html into the stub and run renderer.js against it.
 * @param {object} api  what preload.js would expose as window.api
 * @returns {{ document: object, window: object, timers: Array<{callback: Function, delay: number}>,
 *             observers: Array<{callback: Function, target: object}>, start: () => Promise<void> }}
 *   `start()` fires DOMContentLoaded and waits for the page to finish loading its state;
 *   `window.dispatch(type)` fires a window event such as 'resize';
 *   `window.screen.availHeight` is the height a window can have on this screen.
 */
function loadRenderer(api) {
    const document = createDocument(fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8'));
    const timers = [];
    const observers = [];
    class ResizeObserver {
        constructor(callback) { this.callback = callback; }
        observe(target) { observers.push({ callback: this.callback, target }); }
    }
    const windowListeners = {};
    const window = {
        api,
        screen: { availHeight: 1040 },
        addEventListener(type, listener) {
            windowListeners[type] = [...(windowListeners[type] || []), listener];
        },
        dispatch(type) {
            for (const listener of windowListeners[type] || []) listener({ type });
        },
    };
    const context = {
        document,
        window,
        ResizeObserver,
        console,
        setTimeout(callback, delay) {
            const timer = { callback, delay };
            timers.push(timer);
            return timer;
        },
        clearTimeout(timer) {
            const index = timers.indexOf(timer);
            if (index >= 0) timers.splice(index, 1);
        },
    };
    vm.createContext(context);
    const file = path.join(ROOT, 'renderer.js');
    // The filename lets V8 coverage attribute the run to the real file.
    vm.runInContext(fs.readFileSync(file, 'utf8'), context, { filename: file });
    return { document, window, timers, observers, start: () => document.dispatch('DOMContentLoaded') };
}

module.exports = { createDocument, loadRenderer };
