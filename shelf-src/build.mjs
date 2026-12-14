// node build.mjs        encrypt content/ into shelf/ (asks for the passphrase)
// node build.mjs leaks  stop if commits about to be pushed contain text from content/
import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { randomBytes, pbkdf2Sync, createCipheriv, createHash } from 'node:crypto';
import path from 'node:path';
import vm from 'node:vm';

const SRC = import.meta.dirname;
const ROOT = path.dirname(SRC);
const CONTENT = path.join(SRC, 'content');
const SHELF = path.join(ROOT, 'shelf');
const TARGETS = ['web-llm', 'api', 'n8n', 'python', 'general'];
const MIN_PASSPHRASE = 16;

function stop(msg) {
  console.error(`\nStopped: ${msg}\n`);
  process.exit(1);
}

// ---------- files ----------

// Returns the text of a file, or null if it is not text.
function readText(file) {
  if (/\.(rtf|docx?|odt)$/i.test(file)) {
    try {
      return execFileSync('textutil', ['-convert', 'txt', '-stdout', file], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    } catch { return null; }
  }
  const buf = readFileSync(file);
  const utf16 = buf[0] === 0xff && buf[1] === 0xfe ? 'utf-16le' : buf[0] === 0xfe && buf[1] === 0xff ? 'utf-16be' : null;
  if (!utf16 && buf.includes(0)) return null;
  if (buf.subarray(0, 5).toString('latin1') === '%PDF-') return null;
  try {
    return new TextDecoder(utf16 || 'utf-8', { fatal: true }).decode(buf);
  } catch {
    return new TextDecoder('windows-1252').decode(buf);
  }
}

// Optional header: title, tags and target between two --- lines. Anything else is just text.
function parse(raw) {
  const text = raw.replace(/\r\n?/g, '\n');
  const trim = (s) => s.replace(/^\s*\n/, '').replace(/\s+$/, '');
  const m = /^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(text);
  const meta = {};
  let key = null;
  for (const line of m ? m[1].split('\n') : []) {
    const item = /^\s*-\s+(.*)$/.exec(line);
    const kv = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (item && key) meta[key] += `,${item[1]}`;
    else if (kv) { key = kv[1].toLowerCase(); meta[key] = kv[2]; }
    else if (line.trim() && !line.trim().startsWith('#')) return { meta: {}, body: trim(text) };
  }
  return { meta, body: trim(m ? text.slice(m[0].length) : text) };
}

function loadContent() {
  const prompts = [];
  const skipped = [];
  const ids = new Set();
  const unquote = (s) => s.trim().replace(/^(["'])(.*)\1$/, '$2').trim();
  const files = existsSync(CONTENT) ? readdirSync(CONTENT, { recursive: true, withFileTypes: true }) : [];
  const names = files.filter((f) => f.isFile()).map((f) => path.relative(CONTENT, path.join(f.parentPath, f.name))).sort();
  for (const file of names) {
    if (file.split(path.sep).some((part) => /^[._]/.test(part))) continue; // drafts and .DS_Store
    const text = readText(path.join(CONTENT, file));
    if (text === null) { skipped.push(`${file} (not a text file)`); continue; }
    const { meta, body } = parse(text);
    if (!body) { skipped.push(`${file} (empty)`); continue; }

    const name = file.replace(/\.(md|markdown|txt|text|rtf|docx?|odt)$/i, '');
    const base = name.toLowerCase().replace(/[\\/]/g, '--').replace(/[^\p{L}\p{N}_-]+/gu, '-');
    let id = base;
    for (let n = 2; ids.has(id); n++) id = `${base}-${n}`;
    ids.add(id);
    const target = unquote(meta.target || '').toLowerCase();
    const tags = (meta.tags || '').replace(/^\[|\]$/g, '').split(',').map((t) => unquote(t).toLowerCase()).filter(Boolean);
    prompts.push({
      id, file, title: unquote(meta.title || '') || path.basename(name),
      tags: [...new Set(tags)], target: TARGETS.includes(target) ? target : 'general', body,
    });
  }
  prompts.sort((a, b) => a.title.localeCompare(b.title));
  return { prompts, skipped };
}

// ---------- encryption ----------

// The parameters must match FORMAT in shelf/app.js. The round trip in build() proves they do.
function encrypt(payload, passphrase) {
  let json = JSON.stringify(payload);
  json += ' '.repeat((1024 - (Buffer.byteLength(json) % 1024)) % 1024); // hide exact size
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = pbkdf2Sync(passphrase.normalize('NFC'), salt, 600000, 32, 'sha256');
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(json, 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return {
    v: 1, kdf: 'PBKDF2-SHA256', iter: 600000, cipher: 'AES-256-GCM',
    salt: salt.toString('base64'), iv: iv.toString('base64'), ct: ct.toString('base64'),
  };
}

// Decrypts with the code the web page itself uses.
function decryptLikeThePage(blob, passphrase) {
  const ctx = vm.createContext({ crypto: globalThis.crypto, TextEncoder, TextDecoder, atob, btoa });
  vm.runInContext(readFileSync(path.join(SHELF, 'app.js'), 'utf8'), ctx);
  return ctx.ShelfCore.decryptBlob(blob, passphrase);
}

// One self-contained page that also works opened from disk.
function offlineCopy(blobJson) {
  const read = (f) => readFileSync(path.join(SHELF, f), 'utf8');
  const hash = (s) => `'sha256-${createHash('sha256').update(s).digest('base64')}'`;
  const css = read('style.css');
  const js = read('app.js');
  let html = read('index.html');
  const swap = (find, put) => {
    if (html.split(find).length !== 2) stop(`shelf/index.html must contain exactly one: ${find}`);
    html = html.replace(find, () => put);
  };
  const csp = `default-src 'none'; script-src ${hash(js)}; style-src ${hash(css)}; img-src data:; base-uri 'none'; form-action 'none'`;
  html = html.replace(/(<meta http-equiv="Content-Security-Policy" content=")[^"]*/, (_, a) => a + csp);
  swap('<link rel="stylesheet" href="style.css">', `<style>${css}</style>`);
  swap('<script src="app.js"></script>', `<script>${js}</script>`);
  swap('<script type="application/json" id="shelf-data"></script>', `<script type="application/json" id="shelf-data">${blobJson}</script>`);
  return html;
}

function askHidden(question) {
  const { stdin, stdout } = process;
  if (!stdin.isTTY) stop('run this in a terminal, it needs to ask for the passphrase.');
  return new Promise((resolve) => {
    stdout.write(question);
    stdin.setRawMode(true).setEncoding('utf8').resume();
    let buf = '';
    const onData = (chunk) => {
      if (chunk.startsWith('\u001b')) return; // arrow keys
      for (const c of chunk) {
        if (c === '\r' || c === '\n' || c === '\u0003') {
          stdin.setRawMode(false).pause().removeListener('data', onData);
          stdout.write('\n');
          if (c === '\u0003') process.exit(130);
          return resolve(buf);
        }
        if (c === '\u007f' || c === '\b') buf = [...buf].slice(0, -1).join('');
        else if (c >= ' ') buf += c;
      }
    };
    stdin.on('data', onData);
  });
}

async function build() {
  const { prompts, skipped } = loadContent();
  for (const p of prompts) console.log(`  + ${p.file}`);
  for (const s of skipped) console.log(`  ! SKIPPED ${s}`);
  if (!prompts.length) stop('no text files in shelf-src/content/.');

  const passphrase = await askHidden('Passphrase: ');
  if ([...passphrase].length < MIN_PASSPHRASE) stop(`the passphrase needs at least ${MIN_PASSPHRASE} characters. Four or more random words works well.`);
  if (passphrase !== await askHidden('Repeat passphrase: ')) stop('the two passphrases differ. Nothing was changed.');

  const payload = { v: 1, built: new Date().toISOString(), prompts };
  const blob = encrypt(payload, passphrase);
  const back = await decryptLikeThePage(blob, passphrase);
  if (JSON.stringify(back) !== JSON.stringify(payload)) stop('the page could not decrypt the result. Nothing was changed.');

  const blobJson = JSON.stringify(blob);
  const offline = offlineCopy(blobJson);
  writeFileSync(path.join(SHELF, 'data.enc.json'), blobJson + '\n');
  writeFileSync(path.join(SHELF, 'shelf.html'), offline);
  console.log(`Encrypted ${prompts.length} file(s).`);
}

// ---------- leak check ----------

function leaks() {
  const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 2 ** 30 });
  const range = 'origin/master..HEAD';
  if (git('log', '-m', '--format=', '--name-only', range, '--', 'shelf-src/content').trim()) {
    stop('a commit contains files from shelf-src/content/. Nothing was pushed.');
  }
  const norm = (s) => s.toLowerCase().replace(/\s+/g, ' ').trim();
  const added = norm(git('log', '-m', '-p', '--format=', range).split('\n').filter((l) => l.startsWith('+')).map((l) => l.slice(1)).join('\n'));
  const html = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  for (const p of loadContent().prompts) {
    for (const line of p.body.split('\n').map((l) => l.trim()).filter((l) => norm(l).length >= 24)) {
      if ([line, JSON.stringify(line).slice(1, -1), html(line)].some((v) => added.includes(norm(v)))) {
        stop(`a commit contains readable text from ${p.file}. Nothing was pushed.\nThe line: ${line.slice(0, 80)}`);
      }
    }
  }
}

if (process.argv[2] === 'leaks') leaks();
else await build();
