/* RollFast — Popup Controller */
(function () {
  'use strict';

  const { loadSettings, saveSettings, DEFAULT_SETTINGS } = window.R20BG_CONFIG;

  const CHECKBOX_KEYS = [
    'enabled',
    'smartWebglDedup',
    'zoomCoalesce',
    'fastCanvas',
    'capCanvasDpr',
    'chatTrimmer',
    'cssContainment',
    'reduceMotion',
    'lazyImages',
    'modernTheme',
    'compactAvatars',
    'compactToolbar',
    'resizableSidebar',
    'commandPalette',
    'showPerfHud'
  ];

  const controlsWrap = document.getElementById('controls-wrap');
  const fpsSelect = document.getElementById('opt-fpsMode');
  const readPixelsSelect = document.getElementById('opt-readPixelsMode');
  const offscreen2dSelect = document.getElementById('opt-offscreen2dMode');
  const tileScrollSelect = document.getElementById('opt-tileScrollMode');
  const chatMaxRange = document.getElementById('opt-chatMaxMessages');
  const chatMaxVal = document.getElementById('chat-max-val');
  const chatLimitRow = document.getElementById('chat-limit-row');
  const presetBtns = Array.from(document.querySelectorAll('#theme-presets .pill'));
  const statusNote = document.getElementById('status-note');
  const diagBtn = document.getElementById('btn-diag');

  let activeTabId = null;
  let diagReady = false;
  let diagBusy = false;

  function syncPopupDiagBtn(ready, waitSec, connected) {
    diagReady = Boolean(ready && connected);
    if (!diagBtn || diagBusy) return;
    if (!connected) {
      diagBtn.disabled = true;
      diagBtn.textContent = 'Copy Perf Report';
      diagBtn.title = 'Open an active Roll20 tabletop tab first';
    } else if (diagReady) {
      diagBtn.disabled = false;
      diagBtn.textContent = 'Copy Perf Report';
      diagBtn.title = 'Copy clean post-load performance telemetry';
    } else {
      diagBtn.disabled = true;
      const sec = Math.max(1, Number(waitSec) || 6);
      diagBtn.textContent = `Warming up (${sec}s)…`;
      diagBtn.title = 'Waiting for initial map load to settle before capturing metrics';
    }
  }

  function renderSettings(s) {
    CHECKBOX_KEYS.forEach((key) => {
      const el = document.getElementById(`opt-${key}`);
      if (el) el.checked = Boolean(s[key]);
    });

    fpsSelect.value = s.fpsMode;
    readPixelsSelect.value = s.readPixelsMode;
    offscreen2dSelect.value = s.offscreen2dMode;
    tileScrollSelect.value = s.tileScrollMode;
    chatMaxRange.value = String(s.chatMaxMessages);
    chatMaxVal.textContent = String(s.chatMaxMessages);
    chatLimitRow.style.opacity = s.chatTrimmer ? '1' : '0.45';
    controlsWrap.classList.toggle('is-disabled', !s.enabled);

    presetBtns.forEach((btn) => {
      btn.classList.toggle('is-active', s.modernTheme && btn.dataset.preset === s.themePreset);
    });
  }

  function updateSetting(patch) {
    return saveSettings(patch).then((next) => {
      renderSettings(next);
      return next;
    });
  }

  function queryActiveTabStats() {
    if (!chrome.tabs || !chrome.tabs.query) return;

    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const tab = tabs && tabs[0];
      if (!tab || !tab.id) {
        statusNote.textContent = 'Open app.roll20.net/editor to see live metrics.';
        syncPopupDiagBtn(false, 0, false);
        return;
      }

      activeTabId = tab.id;
      chrome.tabs.sendMessage(tab.id, { type: 'r20bg:getStats' }, (res) => {
        if (chrome.runtime.lastError || !res || !res.ok || !res.stats) {
          activeTabId = null;
          statusNote.textContent = 'Open a Roll20 tabletop tab to see live telemetry.';
          syncPopupDiagBtn(false, 0, false);
          return;
        }

        const st = res.stats;
        document.getElementById('stat-fps').textContent = st.isIdle ? `${st.fps} (idle)` : `${st.fps}`;
        document.getElementById('stat-dom').textContent = String(st.totalDomNodes);
        document.getElementById('stat-chat').textContent =
          st.stashedChatMessages > 0
            ? `${st.activeChatMessages}+${st.stashedChatMessages}`
            : String(st.activeChatMessages);
        document.getElementById('stat-heap').textContent =
          typeof st.heapUsedMB === 'number' ? `${st.heapUsedMB} MB` : 'n/a';

        syncPopupDiagBtn(st.perfReady, st.perfWaitSec, true);
        statusNote.textContent = `Connected to active Roll20 tab · ${st.frameMs}ms/frame`;
      });
    });
  }

  // Wire checkboxes
  CHECKBOX_KEYS.forEach((key) => {
    const el = document.getElementById(`opt-${key}`);
    if (!el) return;
    el.addEventListener('change', () => {
      updateSetting({ [key]: el.checked });
    });
  });

  fpsSelect.addEventListener('change', () => {
    updateSetting({ fpsMode: fpsSelect.value });
  });

  readPixelsSelect.addEventListener('change', () => {
    updateSetting({ readPixelsMode: readPixelsSelect.value });
  });

  offscreen2dSelect.addEventListener('change', () => {
    updateSetting({ offscreen2dMode: offscreen2dSelect.value });
  });

  tileScrollSelect.addEventListener('change', () => {
    updateSetting({ tileScrollMode: tileScrollSelect.value });
  });

  chatMaxRange.addEventListener('input', () => {
    chatMaxVal.textContent = chatMaxRange.value;
  });

  chatMaxRange.addEventListener('change', () => {
    updateSetting({ chatMaxMessages: Number(chatMaxRange.value) });
  });

  presetBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      updateSetting({ modernTheme: true, themePreset: btn.dataset.preset });
    });
  });

  document.getElementById('btn-trim').addEventListener('click', () => {
    if (!activeTabId) return;
    chrome.tabs.sendMessage(activeTabId, { type: 'r20bg:trimChat' }, () => {
      queryActiveTabStats();
    });
  });

  document.getElementById('btn-diag').addEventListener('click', (e) => {
    if (!activeTabId || !diagReady) return;
    const btn = e.currentTarget;
    diagBusy = true;
    btn.textContent = 'Reading...';
    const done = (label, delay) => {
      btn.textContent = label;
      window.setTimeout(() => {
        diagBusy = false;
        syncPopupDiagBtn(diagReady, 0, Boolean(activeTabId));
      }, delay);
    };
    chrome.tabs.sendMessage(activeTabId, { type: 'r20bg:getDiag' }, (res) => {
      if (chrome.runtime.lastError || !res || !res.ok || !res.report) {
        done('No Tab', 1400);
        return;
      }
      const text = JSON.stringify(res.report, null, 2);
      navigator.clipboard.writeText(text).then(() => {
        done('Copied!', 1600);
      }).catch(() => {
        done('Copy Failed', 1600);
      });
    });
  });

  document.getElementById('btn-reset').addEventListener('click', () => {
    saveSettings(DEFAULT_SETTINGS).then((next) => {
      renderSettings(next);
    });
  });

  loadSettings().then((s) => {
    renderSettings(s);
    queryActiveTabStats();
    window.setInterval(queryActiveTabStats, 1200);
  });
})();
