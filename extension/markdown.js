(function (global) {
  'use strict';

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }

  function safeUrl(raw) {
    const url = String(raw || '').trim();
    if (/^(https?:|mailto:)/i.test(url)) return url;
    return '#';
  }

  function safeImageUrl(raw) {
    const url = String(raw || '').trim();
    if (/^(https?:|data:image\/(png|jpe?g|gif|webp);base64,)/i.test(url)) return url;
    return '';
  }

  function inline(raw) {
    const codes = [];
    let s = String(raw == null ? '' : raw).replace(/`([^`\n]+)`/g, function (m, c) {
      codes.push(c);
      return '\u0000C' + (codes.length - 1) + '\u0000';
    });
    s = escapeHtml(s);
    s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/g, function (m, alt, url) {
      const u = safeImageUrl(url);
      if (!u) return alt;
      return '<img src="' + u + '" alt="' + alt + '" loading="lazy">';
    });
    s = s.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/g, function (m, label, url) {
      const u = safeUrl(url);
      if (u === '#') return label;
      return '<a href="' + u + '" target="_blank" rel="noopener noreferrer">' + label + '</a>';
    });
    s = s.replace(/\*\*\*([^*\n]+)\*\*\*/g, '<strong><em>$1</em></strong>');
    s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/__([^_\n]+)__/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
    s = s.replace(/(^|[^_])_([^_\n]+)_/g, '$1<em>$2</em>');
    s = s.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
    s = s.replace(/\u0000C(\d+)\u0000/g, function (m, i) {
      return '<code>' + escapeHtml(codes[Number(i)]) + '</code>';
    });
    s = s.replace(/\n/g, '<br>');
    return s;
  }

  function splitTableRow(line) {
    let s = String(line || '').trim();
    if (s.charAt(0) === '|') s = s.slice(1);
    if (s.charAt(s.length - 1) === '|') s = s.slice(0, -1);
    return s.split('|').map(function (c) { return c.trim(); });
  }

  function isTableSeparator(line) {
    if (!line || line.indexOf('-') < 0) return false;
    const cells = splitTableRow(line);
    if (cells.length < 2) return false;
    return cells.every(function (c) { return /^:?-{2,}:?$/.test(c); });
  }

  function isTableStart(lines, i) {
    return !!(lines[i] && lines[i].indexOf('|') >= 0 && lines[i + 1] && isTableSeparator(lines[i + 1]));
  }

  function isHr(line) {
    return /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line);
  }

  function isListLine(line) {
    return /^\s{0,3}([-*+]|\d+[.)])\s+/.test(line);
  }

  function isFence(line) {
    return /^\s{0,3}```/.test(line);
  }

  function startsBlock(lines, i) {
    const line = lines[i];
    if (!line || !line.trim()) return true;
    if (isFence(line)) return true;
    if (/^\s{0,3}#{1,6}\s+/.test(line)) return true;
    if (/^\s{0,3}>\s?/.test(line)) return true;
    if (isHr(line)) return true;
    if (isListLine(line)) return true;
    if (isTableStart(lines, i)) return true;
    return false;
  }

  function alignClass(spec) {
    if (!spec) return '';
    const left = spec.charAt(0) === ':';
    const right = spec.charAt(spec.length - 1) === ':';
    if (left && right) return ' class="md-align-center"';
    if (right) return ' class="md-align-right"';
    return '';
  }

  function renderBlocks(lines) {
    const out = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) { i++; continue; }

      if (isFence(line)) {
        const lang = line.trim().slice(3).trim().split(/\s+/)[0] || '';
        const code = [];
        i++;
        while (i < lines.length && !isFence(lines[i])) { code.push(lines[i]); i++; }
        if (i < lines.length) i++;
        const cls = lang ? ' class="language-' + escapeHtml(lang) + '"' : '';
        out.push('<pre><code' + cls + '>' + escapeHtml(code.join('\n')) + '</code></pre>');
        continue;
      }

      const heading = line.match(/^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/);
      if (heading) {
        const level = heading[1].length;
        out.push('<h' + level + '>' + inline(heading[2]) + '</h' + level + '>');
        i++;
        continue;
      }

      if (isHr(line)) {
        out.push('<hr>');
        i++;
        continue;
      }

      if (isTableStart(lines, i)) {
        const header = splitTableRow(lines[i]);
        const aligns = splitTableRow(lines[i + 1]);
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].trim() && lines[i].indexOf('|') >= 0) {
          rows.push(splitTableRow(lines[i]));
          i++;
        }
        let html = '<table><thead><tr>';
        for (let c = 0; c < header.length; c++) {
          html += '<th' + alignClass(aligns[c]) + '>' + inline(header[c] || '') + '</th>';
        }
        html += '</tr></thead><tbody>';
        for (const row of rows) {
          html += '<tr>';
          for (let c = 0; c < header.length; c++) {
            html += '<td' + alignClass(aligns[c]) + '>' + inline(row[c] || '') + '</td>';
          }
          html += '</tr>';
        }
        html += '</tbody></table>';
        out.push(html);
        continue;
      }

      if (/^\s{0,3}>\s?/.test(line)) {
        const inner = [];
        while (i < lines.length && /^\s{0,3}>\s?/.test(lines[i])) {
          inner.push(lines[i].replace(/^\s{0,3}>\s?/, ''));
          i++;
        }
        out.push('<blockquote>' + renderBlocks(inner) + '</blockquote>');
        continue;
      }

      const listMatch = line.match(/^\s{0,3}([-*+]|\d+[.)])\s+(.*)$/);
      if (listMatch) {
        const ordered = /\d/.test(listMatch[1]);
        const items = [];
        while (i < lines.length) {
          const m = lines[i].match(/^\s{0,3}([-*+]|\d+[.)])\s+(.*)$/);
          if (!m || /\d/.test(m[1]) !== ordered) break;
          let item = m[2];
          let prefix = '';
          const task = item.match(/^\[([ xX])\]\s+(.*)$/);
          if (task) {
            prefix = task[1].toLowerCase() === 'x' ? '☑ ' : '☐ ';
            item = task[2];
          }
          items.push('<li>' + prefix + inline(item) + '</li>');
          i++;
        }
        const tag = ordered ? 'ol' : 'ul';
        out.push('<' + tag + '>' + items.join('') + '</' + tag + '>');
        continue;
      }

      const para = [];
      while (i < lines.length && !startsBlock(lines, i)) {
        para.push(lines[i]);
        i++;
      }
      if (para.length) {
        out.push('<p>' + inline(para.join('\n')) + '</p>');
      } else {
        i++;
      }
    }
    return out.join('');
  }

  function renderMarkdown(text) {
    const normalized = String(text == null ? '' : text).replace(/\r\n?/g, '\n');
    return '<div class="md">' + renderBlocks(normalized.split('\n')) + '</div>';
  }

  global.renderMarkdown = renderMarkdown;
  global.escapeHtml = escapeHtml;
})(typeof window !== 'undefined' ? window : globalThis);
