import assert from 'node:assert/strict';
import { cssImageUrl, encodeCssImageUrl, sanitizeThemeCssValue, themeCssDeclaration } from '../frontend/js/shared/format.js';

const hostileUrl = 'https://cdn.example/a.png\");}\nbody{background:url(https://evil.example/x)}';
const encoded = encodeCssImageUrl(hostileUrl);
assert.equal(/[\u0000-\u0020\u007f"'()\\<>]/.test(encoded), false);
assert.match(cssImageUrl(hostileUrl), /^url\("https:\/\/cdn\.example\/a\.png[^"\r\n]*"\)$/);
assert.equal(cssImageUrl('   '), '');

const text = sanitizeThemeCssValue('hello";}\r\nbody{color:red}\\path\'');
assert.doesNotMatch(text, /[;{}\r\n]/);
assert.match(text, /\\"/);
assert.match(text, /\\\\path/);

assert.equal(themeCssDeclaration('hero_title', 'text', 'hello'), '--nie-sla-hero-title: hello;');
assert.equal(themeCssDeclaration('bad;key', 'text', 'x'), '');
assert.equal(themeCssDeclaration('hero', 'unknown', 'x'), '');
assert.equal(themeCssDeclaration('logo_url', 'image', 'https://cdn.example/logo.png'), '--nie-sla-logo-url: url("https://cdn.example/logo.png");');
const imageDeclaration = themeCssDeclaration('logo_url', 'image', hostileUrl);
assert.match(imageDeclaration, /^--nie-sla-logo-url: url\("[^"\r\n]*"\);$/);
assert.doesNotMatch(imageDeclaration, /\r|\n/);

console.log('frontend CSS safety tests passed');
