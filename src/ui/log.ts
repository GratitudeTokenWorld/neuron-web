/**
 * The in-app console: log buffer, mobile log panel, console.* capture.
 *
 * Moved verbatim from src/main.ts (2026-10-17 split); see src/ui/state.ts for
 * who owns the shared mutable state.
 */
import { loadModels } from '../core/face-verify';
import { escHtml, fmtTime } from './dom';

const logBuffer: { html: string; level: string }[] = [];
let unreadLogCount = 0;

function makeLogEntry(msg: string, level: string): HTMLElement {
  const entry = document.createElement('div');
  entry.className = `log-entry ${level}`;
  entry.innerHTML = `<span class="time">[${fmtTime(Date.now())}]</span><span class="msg">${escHtml(msg)}</span>`;
  return entry;
}

export function addLog(msg: string, level: 'info' | 'success' | 'warn' | 'error' = 'info') {
  const entry = makeLogEntry(msg, level);
  const html = entry.outerHTML;

  logBuffer.push({ html, level });
  if (logBuffer.length > 500) logBuffer.shift();

  // Write to mobile panel if open, otherwise increment badge
  const panel = document.getElementById('mobileLogPanel');
  const scroller = document.getElementById('mobileLogScroller');
  if (panel?.classList.contains('open') && scroller) {
    scroller.appendChild(entry);
    scroller.scrollTop = scroller.scrollHeight;
  } else {
    unreadLogCount++;
    const badge = document.getElementById('logFabBadge');
    if (badge) {
      badge.textContent = unreadLogCount > 99 ? '99+' : String(unreadLogCount);
      badge.style.display = 'flex';
    }
  }
}

/** Route every console.* call into the in-app log. Runs once at boot. */
export function installConsoleCapture(): void {
  // Intercept all console.* calls so every module's logs appear in the custom console.
  // Originals are preserved so browser devtools still work normally.
  {
    const _log   = console.log.bind(console);
    const _info  = console.info.bind(console);
    const _warn  = console.warn.bind(console);
    const _error = console.error.bind(console);

    const fmt = (args: unknown[]) => args.map(a =>
      typeof a === 'string' ? a : (() => { try { return JSON.stringify(a); } catch { return String(a); } })()
    ).join(' ');

    console.log   = (...a: unknown[]) => { _log(...a);   addLog(fmt(a), 'info'); };
    console.info  = (...a: unknown[]) => { _info(...a);  addLog(fmt(a), 'info'); };
    console.warn  = (...a: unknown[]) => { _warn(...a);  addLog(fmt(a), 'warn'); };
    console.error = (...a: unknown[]) => { _error(...a); addLog(fmt(a), 'error'); };
  }
}

/** Wire the log FAB and panel after DOM is ready. */
export function wireLogPanel(): void {
  // Wire up log FAB and panel after DOM is ready
  document.addEventListener('DOMContentLoaded', () => {
    const fab = document.getElementById('logFab');
    const panel = document.getElementById('mobileLogPanel');
    const scroller = document.getElementById('mobileLogScroller');
    const closeBtn = document.getElementById('mobileLogClose');
    const copyBtn = document.getElementById('mobileLogCopy');
    const clearBtn = document.getElementById('mobileLogClear');
    const badge = document.getElementById('logFabBadge');
    if (!fab || !panel || !scroller || !closeBtn || !copyBtn || !clearBtn || !badge) return;

    const openPanel = () => {
      // Populate from buffer (replace scroller contents)
      scroller.innerHTML = logBuffer.map(e => e.html).join('');
      panel.classList.add('open');
      scroller.scrollTop = scroller.scrollHeight;
      unreadLogCount = 0;
      badge.style.display = 'none';
    };

    const closePanel = () => panel.classList.remove('open');

    fab.addEventListener('click', () => {
      if (panel.classList.contains('open')) closePanel(); else openPanel();
    });
    closeBtn.addEventListener('click', closePanel);

    clearBtn.addEventListener('click', () => {
      logBuffer.length = 0;
      scroller.innerHTML = '';
      unreadLogCount = 0;
      badge.style.display = 'none';
    });

    copyBtn.addEventListener('click', async () => {
      const text = logBuffer.map(e => {
        const tmp = document.createElement('div');
        tmp.innerHTML = e.html;
        return tmp.textContent ?? '';
      }).join('\n');
      try {
        await navigator.clipboard.writeText(text);
        const orig = copyBtn.innerHTML;
        copyBtn.innerHTML = '<svg viewBox="0 0 16 16" fill="none" stroke="var(--success)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="2,8 6,12 14,4"/></svg>';
        setTimeout(() => { copyBtn.innerHTML = orig; }, 1200);
      } catch { /* clipboard denied */ }
    });

    // P6: start loading face models as soon as the user begins typing a username,
    // so models are ready by the time they click Create Account.
    const newUsernameInput = document.getElementById('newUsername');
    if (newUsernameInput) {
      newUsernameInput.addEventListener('input', () => { loadModels().catch(() => {}); }, { once: true });
    }
  });
}
