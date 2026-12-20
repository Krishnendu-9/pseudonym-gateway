/* global document, localStorage */
// The demo page's wiring (ADR-063): reads the controls, calls the bundled
// demo, and shows each step as text (textContent only, never HTML, so an
// answer can never become markup on this page).

import { exampleMessage, runDemo } from './demo.js';

const $ = (id) => document.getElementById(id);
// Any placeholder shape restoration knows, to highlight it.
const PLACEHOLDER = /\[[A-Za-z]+[_ ][0-9]{1,4}\]|\b[A-Z][A-Za-z]*_[0-9]{1,4}\b/g;

function show(element, text, highlight) {
  element.replaceChildren();
  element.classList.remove('empty');
  let last = 0;
  if (highlight) {
    for (const match of text.matchAll(PLACEHOLDER)) {
      element.append(text.slice(last, match.index));
      const mark = document.createElement('mark');
      mark.textContent = match[0];
      element.append(mark);
      last = match.index + match[0].length;
    }
  }
  element.append(text.slice(last));
}

function listChunks(element, chunks) {
  element.replaceChildren(
    ...(chunks ?? []).map((chunk) => {
      const item = document.createElement('li');
      item.textContent = JSON.stringify(chunk);
      return item;
    }),
  );
}

let seed = 1;
$('example').addEventListener('click', () => {
  $('text').value = exampleMessage(seed++);
});

$('send').addEventListener('click', () => {
  const text = $('text').value;
  const out = runDemo(text, $('mode').value, $('stream').checked);
  show($('sent'), text, false);
  show($('saw'), out.providerSaw, true);
  show($('answered'), out.providerAnswered, true);
  show($('got'), out.got, true);
  // How many different values were replaced, counted from the placeholders.
  const replaced = new Set(out.providerSaw.match(/\[[A-Z]+_[0-9]{1,4}\]/g) ?? []).size;
  $('entityCount').textContent = `${replaced} ${replaced === 1 ? 'value' : 'values'} replaced`;
  listChunks($('providerChunks'), out.providerChunks);
  listChunks($('clientChunks'), out.clientChunks);
});

$('example').click();
$('send').click();

// Theme switch: system (the default), light or dark. Only the word "light" or
// "dark" is kept in this browser's local storage; nothing is sent anywhere.
const THEMES = [null, 'light', 'dark'];
const THEME_LABEL = { null: 'follows your system', light: 'light', dark: 'dark' };
function readTheme() {
  try {
    const saved = localStorage.getItem('pseudonym-theme');
    return saved === 'light' || saved === 'dark' ? saved : null;
  } catch {
    return null;
  }
}
function applyTheme(theme) {
  const root = document.documentElement;
  if (theme === null) root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', theme);
  const label = `Theme: ${THEME_LABEL[theme]}`;
  $('theme').setAttribute('aria-label', `${label}. Click to change.`);
  $('theme').setAttribute('title', label);
}
let theme = readTheme();
applyTheme(theme);
$('theme').addEventListener('click', () => {
  theme = THEMES[(THEMES.indexOf(theme) + 1) % THEMES.length];
  applyTheme(theme);
  try {
    if (theme === null) localStorage.removeItem('pseudonym-theme');
    else localStorage.setItem('pseudonym-theme', theme);
  } catch {
    // Storage may be blocked; the choice then lasts until the page closes.
  }
});
