// A small TOML 1.0 reader for wrangler.toml, so the guard has no dependency (it runs before any install).
// It reads every construct TOML 1.0 defines; offset date-times and times stay strings (the guard never
// reads them). Anything it cannot read is an error, never a guess. test/toml.test.mjs compares it with
// Python's tomllib on every committed wrangler config.

class TomlError extends Error {}

const BARE_KEY = /[A-Za-z0-9_-]/;
const ESCAPES = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', '"': '"', '\\': '\\' };
const DATE_TIME =
  /^(\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})?)?|\d{2}:\d{2}:\d{2}(?:\.\d+)?)/;

/** Tables defined by a header or a key, and inline tables/arrays that later keys must not extend. */
const DEFINED = Symbol('defined');
const FROZEN = Symbol('frozen');

function isTable(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function newTable() {
  return Object.create(null);
}

/** The reader's state: the text, the position and line it reached, and the table keys go into. */
class TomlReader {
  constructor(text) {
    this.text = text;
    this.pos = 0;
    this.line = 1;
    this.root = newTable();
    this.current = this.root;
  }

  fail(message) {
    throw new TomlError(`TOML line ${this.line}: ${message}`);
  }
  peek(offset = 0) {
    return this.text[this.pos + offset];
  }
  startsWith(token) {
    return this.text.startsWith(token, this.pos);
  }
  advance(count = 1) {
    for (let index = 0; index < count; index += 1) {
      if (this.text[this.pos] === '\n') this.line += 1;
      this.pos += 1;
    }
  }

  skipSpaces() {
    while (this.peek() === ' ' || this.peek() === '\t') this.advance();
  }
  skipComment() {
    if (this.peek() !== '#') return;
    while (this.pos < this.text.length && this.peek() !== '\n') {
      const code = this.text.charCodeAt(this.pos);
      if ((code < 0x20 && code !== 0x09) || code === 0x7f) this.fail('control character in a comment');
      this.advance();
    }
  }
  skipNewline() {
    if (this.startsWith('\r\n')) this.advance(2);
    else if (this.peek() === '\n') this.advance();
    else return false;
    return true;
  }
  /** Whitespace, comments and newlines (inside arrays). */
  skipBlank() {
    for (;;) {
      this.skipSpaces();
      this.skipComment();
      if (!this.skipNewline()) return;
    }
  }
  endOfLine() {
    this.skipSpaces();
    this.skipComment();
    if (this.pos >= this.text.length) return;
    if (!this.skipNewline()) this.fail(`unexpected ${JSON.stringify(this.peek())}`);
  }

  parseBasicString() {
    this.advance(); // "
    let value = '';
    for (;;) {
      if (this.pos >= this.text.length || this.peek() === '\n' || this.peek() === '\r')
        this.fail('unterminated string');
      const char = this.peek();
      if (char === '"') {
        this.advance();
        return value;
      }
      if (char === '\\') {
        value += this.parseEscape();
        continue;
      }
      this.checkStringChar(char);
      value += char;
      this.advance();
    }
  }
  parseEscape() {
    this.advance(); // backslash
    const char = this.peek();
    if (char in ESCAPES) {
      this.advance();
      return ESCAPES[char];
    }
    if (char === 'u' || char === 'U') {
      const length = char === 'u' ? 4 : 8;
      const hex = this.text.slice(this.pos + 1, this.pos + 1 + length);
      if (!new RegExp(`^[0-9A-Fa-f]{${length}}$`).test(hex)) this.fail('invalid unicode escape');
      const code = Number.parseInt(hex, 16);
      if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) this.fail('invalid unicode scalar');
      this.advance(1 + length);
      return String.fromCodePoint(code);
    }
    return this.fail(`invalid escape \\${char}`);
  }
  checkStringChar(char) {
    const code = char.charCodeAt(0);
    if ((code < 0x20 && code !== 0x09) || code === 0x7f) this.fail('control character in a string');
  }
  parseMultilineBasicString() {
    this.advance(3);
    this.skipNewline();
    let value = '';
    for (;;) {
      if (this.pos >= this.text.length) this.fail('unterminated multi-this.line string');
      if (this.startsWith('"""')) {
        // Up to two quotes may sit right before the closing delimiter.
        let quotes = 3;
        while (this.peek(quotes) === '"' && quotes < 5) quotes += 1;
        value += '"'.repeat(quotes - 3);
        this.advance(quotes);
        return value;
      }
      const char = this.peek();
      if (char === '\\') {
        // A line-ending backslash trims the newline and the whitespace after it.
        let look = this.pos + 1;
        while (this.text[look] === ' ' || this.text[look] === '\t') look += 1;
        if (this.text[look] === '\n' || (this.text[look] === '\r' && this.text[look + 1] === '\n')) {
          this.advance(look - this.pos);
          while (this.peek() === ' ' || this.peek() === '\t' || this.peek() === '\n' || this.peek() === '\r')
            this.advance();
          continue;
        }
        value += this.parseEscape();
        continue;
      }
      if (char === '\r' && this.peek(1) === '\n') {
        value += '\n';
        this.advance(2);
        continue;
      }
      if (char !== '\n') this.checkStringChar(char);
      value += char;
      this.advance();
    }
  }
  parseLiteralString() {
    this.advance();
    const start = this.pos;
    while (this.peek() !== "'") {
      if (this.pos >= this.text.length || this.peek() === '\n' || this.peek() === '\r')
        this.fail('unterminated literal string');
      this.checkStringChar(this.peek());
      this.advance();
    }
    const value = this.text.slice(start, this.pos);
    this.advance();
    return value;
  }
  parseMultilineLiteralString() {
    this.advance(3);
    this.skipNewline();
    let value = '';
    for (;;) {
      if (this.pos >= this.text.length) this.fail('unterminated multi-this.line literal string');
      if (this.startsWith("'''")) {
        let quotes = 3;
        while (this.peek(quotes) === "'" && quotes < 5) quotes += 1;
        value += "'".repeat(quotes - 3);
        this.advance(quotes);
        return value;
      }
      const char = this.peek();
      if (char === '\r' && this.peek(1) === '\n') {
        value += '\n';
        this.advance(2);
        continue;
      }
      if (char !== '\n') this.checkStringChar(char);
      value += char;
      this.advance();
    }
  }

  parseKeyPart() {
    if (this.peek() === '"') return this.parseBasicString();
    if (this.peek() === "'") return this.parseLiteralString();
    const start = this.pos;
    while (this.pos < this.text.length && BARE_KEY.test(this.peek())) this.advance();
    if (start === this.pos) this.fail('expected a key');
    return this.text.slice(start, this.pos);
  }
  parseKey() {
    const parts = [];
    for (;;) {
      this.skipSpaces();
      parts.push(this.parseKeyPart());
      this.skipSpaces();
      if (this.peek() !== '.') return parts;
      this.advance();
    }
  }

  parseNumberOrDate() {
    const rest = this.text.slice(this.pos);
    const date = DATE_TIME.exec(rest);
    if (date && /^\d{4}-|^\d{2}:/.test(rest)) {
      this.advance(date[0].length);
      return date[0];
    }
    const special = /^[+-]?(inf|nan)\b/.exec(rest);
    if (special) {
      this.advance(special[0].length);
      if (special[1] === 'nan') return Number.NaN;
      return special[0].startsWith('-') ? -Infinity : Infinity;
    }
    const prefixed = /^0x[0-9A-Fa-f](?:_?[0-9A-Fa-f])*|^0o[0-7](?:_?[0-7])*|^0b[01](?:_?[01])*/.exec(rest);
    if (prefixed) {
      this.advance(prefixed[0].length);
      const digits = prefixed[0].slice(2).replaceAll('_', '');
      return Number.parseInt(digits, { x: 16, o: 8, b: 2 }[prefixed[0][1]]);
    }
    const decimal = /^[+-]?(?:0|[1-9](?:_?\d)*)(?:\.\d(?:_?\d)*)?(?:[eE][+-]?\d(?:_?\d)*)?/.exec(rest);
    if (!decimal || decimal[0] === '' || /^[+-]$/.test(decimal[0])) this.fail('invalid value');
    this.advance(decimal[0].length);
    if (/^[0-9A-Za-z_.]/.test(this.peek() ?? '')) this.fail('invalid number');
    return Number(decimal[0].replaceAll('_', ''));
  }

  parseArray() {
    this.advance(); // [
    const values = [];
    for (;;) {
      this.skipBlank();
      if (this.peek() === ']') {
        this.advance();
        break;
      }
      values.push(this.parseValue());
      this.skipBlank();
      if (this.peek() === ',') {
        this.advance();
        continue;
      }
      if (this.peek() === ']') {
        this.advance();
        break;
      }
      this.fail('expected , or ] in an array');
    }
    values[FROZEN] = true;
    return values;
  }

  parseInlineTable() {
    this.advance(); // {
    const table = newTable();
    this.skipSpaces();
    if (this.peek() === '}') {
      this.advance();
      table[FROZEN] = true;
      return table;
    }
    for (;;) {
      const key = this.parseKey();
      if (this.peek() !== '=') this.fail('expected = in an inline table');
      this.advance();
      this.skipSpaces();
      this.assign(table, key, this.parseValue(), true);
      this.skipSpaces();
      if (this.peek() === ',') {
        this.advance();
        this.skipSpaces();
        continue;
      }
      if (this.peek() === '}') {
        this.advance();
        break;
      }
      this.fail('expected , or } in an inline table');
    }
    this.freeze(table);
    return table;
  }
  freeze(table) {
    table[FROZEN] = true;
    for (const value of Object.values(table)) if (isTable(value)) this.freeze(value);
  }

  parseValue() {
    if (this.startsWith('"""')) return this.parseMultilineBasicString();
    if (this.startsWith("'''")) return this.parseMultilineLiteralString();
    const char = this.peek();
    if (char === '"') return this.parseBasicString();
    if (char === "'") return this.parseLiteralString();
    if (char === '[') return this.parseArray();
    if (char === '{') return this.parseInlineTable();
    if (this.startsWith('true') && !BARE_KEY.test(this.peek(4) ?? '')) {
      this.advance(4);
      return true;
    }
    if (this.startsWith('false') && !BARE_KEY.test(this.peek(5) ?? '')) {
      this.advance(5);
      return false;
    }
    return this.parseNumberOrDate();
  }

  /** Sets a dotted key in a table, creating the intermediate tables a key may define. */
  assign(table, key, value, inline = false) {
    let target = table;
    for (const part of key.slice(0, -1)) {
      if (!(part in target)) {
        target[part] = newTable();
      } else if (!isTable(target[part]) || target[part][FROZEN] || (!inline && target[part][DEFINED] === 'header')) {
        this.fail(`key ${key.join('.')} extends a value that is already defined`);
      }
      target = target[part];
      if (!target[DEFINED]) target[DEFINED] = 'dotted';
    }
    const last = key[key.length - 1];
    if (last in target) this.fail(`duplicate key ${key.join('.')}`);
    target[last] = value;
  }

  parseHeader() {
    const array = this.startsWith('[[');
    this.advance(array ? 2 : 1);
    const key = this.parseKey();
    if (!this.startsWith(array ? ']]' : ']')) this.fail('unterminated table header');
    this.advance(array ? 2 : 1);
    let target = this.root;
    for (const [index, part] of key.entries()) {
      const last = index === key.length - 1;
      if (last && array) {
        if (!(part in target)) {
          const list = [];
          list.arrayOfTables = true;
          target[part] = list;
        }
        const list = target[part];
        if (!Array.isArray(list) || list[FROZEN] || !list.arrayOfTables) {
          this.fail(`[[${key.join('.')}]] redefines a value`);
        }
        const table = newTable();
        table[DEFINED] = 'header';
        list.push(table);
        return table;
      }
      if (!(part in target)) target[part] = newTable();
      let next = target[part];
      if (Array.isArray(next) && next.arrayOfTables) next = next[next.length - 1];
      if (!isTable(next) || next[FROZEN]) this.fail(`[${key.join('.')}] redefines a value`);
      if (last) {
        if (next[DEFINED] === 'header' || next[DEFINED] === 'dotted') this.fail(`[${key.join('.')}] is defined twice`);
        next[DEFINED] = 'header';
      }
      target = next;
    }
    return target;
  }

  read() {
    if (this.text.charCodeAt(0) === 0xfeff) this.pos = 1;
    for (;;) {
      this.skipBlank();
      if (this.pos >= this.text.length) break;
      if (this.peek() === '[') {
        this.current = this.parseHeader();
        this.endOfLine();
        continue;
      }
      const key = this.parseKey();
      if (this.peek() !== '=') this.fail('expected =');
      this.advance();
      this.skipSpaces();
      if (this.pos >= this.text.length || this.peek() === '\n' || this.peek() === '\r' || this.peek() === '#')
        this.fail('missing value');
      this.assign(this.current, key, this.parseValue());
      this.endOfLine();
    }
    return plain(this.root);
  }
}

export function parseToml(text) {
  if (typeof text !== 'string') throw new TomlError('TOML input must be a string.');
  return new TomlReader(text).read();
}

/** Plain objects and arrays (the internal markers removed). */
function plain(value) {
  if (Array.isArray(value)) return value.map(plain);
  // fromEntries defines own properties, so a key such as "__proto__" stays an ordinary key.
  if (isTable(value)) return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, plain(entry)]));
  return value;
}

export { TomlError };
