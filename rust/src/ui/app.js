'use strict';
(function () {
  var csrfMeta = document.querySelector('meta[name="ckm-csrf"]');
  var csrf = csrfMeta ? csrfMeta.getAttribute('content') : '';
  var EXPIRED = 'Session expired — reopen the link printed by codexbridge ui';
  var SHELL_WARN = 'Shell commands run with your full Windows user rights. They can read or change files outside this folder. Only enable for folders you fully trust the AI with.';

  var S = {
    tab: 'overview',
    state: null,
    pairing: null,
    browse: null,      // last /api/browse result
    browsePath: '',    // requested path ('' = roots)
    editor: null,      // {path, name, rule, view, edit, del, shell, block, label, dirty}
    picker: null,      // {data, typed} folder picker for adding an allowed root
    expired: false
  };

  var $main = document.getElementById('main');
  var $side = document.getElementById('side');
  var $tabs = document.getElementById('tabs');
  var $msg = document.getElementById('msg');

  // ---------- helpers ----------
  function h(tag, props, kids) {
    var e = document.createElement(tag);
    if (props) {
      Object.keys(props).forEach(function (k) {
        var v = props[k];
        if (v === undefined || v === null || v === false) return;
        if (k === 'class') e.className = v;
        else if (k === 'text') e.textContent = v;
        else if (k.slice(0, 2) === 'on' && typeof v === 'function') e.addEventListener(k.slice(2), v);
        else if (v === true) e.setAttribute(k, '');
        else e.setAttribute(k, v);
      });
    }
    (kids || []).forEach(function (c) {
      if (c === null || c === undefined || c === false) return;
      e.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    });
    return e;
  }
  function clear(n) { while (n.firstChild) n.removeChild(n.firstChild); }
  function badge(text, kind) { return h('span', { class: 'badge ' + (kind || ''), text: text }); }

  function fmt(v) {
    if (v === null || v === undefined || v === '') return '—';
    var d;
    if (typeof v === 'number' || /^\d+(\.\d+)?$/.test(String(v))) {
      var n = Number(v);
      d = new Date(n < 1e12 ? n * 1000 : n);
    } else d = new Date(v);
    return isNaN(d.getTime()) ? String(v) : d.toLocaleString();
  }

  var msgTimer = null;
  function showMsg(text, ok) {
    clear($msg);
    clearTimeout(msgTimer);
    if (!text) return;
    if (ok) msgTimer = setTimeout(function () { clear($msg); }, 6000);
    $msg.appendChild(h('div', { class: 'bar' + (ok ? ' okmsg' : '') }, [
      h('span', { text: text }),
      h('button', { type: 'button', 'aria-label': 'Dismiss message', text: 'Dismiss', onclick: function () { clear($msg); } })
    ]));
  }

  function api(method, url, body) {
    var opt = { method: method };
    if (method !== 'GET') {
      opt.headers = { 'Content-Type': 'application/json', 'X-CKM-CSRF': csrf };
      opt.body = JSON.stringify(body || {});
    }
    return fetch(url, opt).then(function (res) {
      return res.text().then(function (t) {
        var data = null;
        try { data = t ? JSON.parse(t) : {}; } catch (e) { data = null; }
        if (res.status === 401) {
          S.expired = true;
          showMsg(EXPIRED);
          throw new Error(EXPIRED);
        }
        if (!res.ok) {
          var m = data && data.error ? data.error : 'Request failed (' + res.status + ')';
          throw new Error(m);
        }
        return data || {};
      });
    });
  }

  function act(method, url, body, okText) {
    return api(method, url, body).then(function (d) {
      if (okText) showMsg(okText, true);
      return refresh(true).then(function () { return d; });
    }).catch(function (e) { if (!S.expired) showMsg(e.message); });
  }

  function copyBtn(text, label) {
    var b = h('button', { type: 'button', text: label || 'Copy' });
    b.addEventListener('click', function () {
      var done = function () { b.textContent = 'Copied'; setTimeout(function () { b.textContent = label || 'Copy'; }, 1500); };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(done, function () { showMsg('Copy failed. Select the text and copy it manually.'); });
      } else showMsg('Copy not available. Select the text and copy it manually.');
    });
    return b;
  }

  function accessBadge(a) {
    if (!a) return badge('Not shared', '');
    if (!a.view && !a.create && !a.edit && !a.delete && !a.shell) return badge('Blocked', 'bad');
    if (a.shell) return badge('Shell', 'bad');
    if (a.delete) return badge('Edit + delete', 'warn');
    if (a.edit) return badge('Edit', 'info');
    if (a.create) return badge('View + new files', 'info');
    return badge('View', 'ok');
  }

  // Line icons on a 24px grid. Fixed path data only; never user content.
  var ICONS = {
    overview: 'M4 5h7v6H4zM13 5h7v4h-7zM13 11h7v8h-7zM4 13h7v6H4z',
    folders: 'M3 7a2 2 0 0 1 2-2h4l2 2.5h8a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
    tasks: 'M4 6.5l1.5 1.5L8 5.5M4 13l1.5 1.5L8 12M4 19.500l1.5 1.5L8 18.500M11.500 7H20M11.500 13.500H20M11.500 20H20',
    devices: 'M4 5h16v11H4zM9 20h6M12 16v4',
    relay: 'M7 18a4 4 0 0 1-.6-7.950 6 6 0 0 1 11.500 1.100A3.500 3.500 0 0 1 17.500 18z',
    ai: 'M12 3.500l1.900 5.100 5.100 1.900-5.100 1.900L12 17.500l-1.900-5.100L5 10.500l5.100-1.900zM18.500 16l.8 2.200 2.200.8-2.200.8-.8 2.200-.8-2.200-2.200-.8 2.200-.8z'
  };
  function icon(name, cls) {
    var ns = 'http://www.w3.org/2000/svg';
    var s = document.createElementNS(ns, 'svg');
    s.setAttribute('viewBox', '0 0 24 24');
    s.setAttribute('class', 'icon ' + (cls || ''));
    s.setAttribute('aria-hidden', 'true');
    var p = document.createElementNS(ns, 'path');
    p.setAttribute('d', ICONS[name]);
    s.appendChild(p);
    return s;
  }

  function pageHead(title, lead, action) {
    return h('div', { class: 'pagehead' }, [
      h('div', { class: 'grow' }, [h('h1', { text: title }), h('p', { class: 'muted', text: lead })]),
      action || null
    ]);
  }

  // Side panel over the page. The rest of the page is inert while it is open (see render).
  function drawer(title, sub, kids, onclose) {
    var panel = h('section', { class: 'drawer', role: 'dialog', 'aria-modal': 'true', 'aria-label': title }, [
      h('div', { class: 'row spread' }, [
        h('h2', { text: title }),
        h('button', { type: 'button', class: 'ghost', text: 'Close', onclick: onclose })
      ]),
      sub ? h('p', { class: 'small muted mono', text: sub }) : null
    ].concat(kids));
    var back = h('div', { class: 'backdrop' }, [panel]);
    back.addEventListener('mousedown', function (ev) { if (ev.target === back) onclose(); });
    back.addEventListener('keydown', function (ev) { if (ev.key === 'Escape') onclose(); });
    return back;
  }
  function ruleAccess(r) { return { view: r.canView, create: r.canCreate, edit: r.canEdit, delete: r.canDelete, shell: r.canShell }; }

  function stateKind(s) {
    if (s === 'completed' || s === 'succeeded' || s === 'active') return 'ok';
    if (s === 'failed' || s === 'revoked' || s === 'cancelled' || s === 'error') return 'bad';
    if (s === 'awaiting_local_approval' || s === 'paused') return 'warn';
    if (s === 'running' || s === 'queued') return 'info';
    return '';
  }

  // ---------- data ----------
  var timer = null;
  function refresh(force) {
    // Do not re-render under the user while they edit a rule or pick a folder.
    if (!force && ((S.editor && S.editor.dirty) || S.picker)) return Promise.resolve();
    return api('GET', '/api/state').then(function (st) {
      // Re-render only when something changed, so the page does not jump or lose focus every 5 s.
      var text = JSON.stringify(st);
      if (!force && text === S.stateText) return;
      S.stateText = text;
      S.state = st;
      if (S.tab === 'folders' && !S.browse) return loadBrowse(S.browsePath, true);
      render();
    }).catch(function (e) { if (!S.expired) showMsg(e.message); });
  }

  function loadBrowse(path, keepEditor) {
    S.browsePath = path || '';
    var url = '/api/browse' + (path ? '?path=' + encodeURIComponent(path) : '');
    return api('GET', url).then(function (d) {
      S.browse = d;
      if (!keepEditor) S.editor = null;
      render();
    }).catch(function (e) { if (!S.expired) showMsg(e.message); });
  }

  function schedule() {
    clearInterval(timer);
    timer = setInterval(function () { if (!S.expired && !document.hidden) refresh(false); }, 5000);
  }

  // ---------- nav ----------
  var TABS = [['overview', 'Overview'], ['folders', 'Folders'], ['tasks', 'Tasks'], ['devices', 'Devices']];
  function setTab(t) {
    if (S.editor && S.editor.dirty && !confirm('Discard unsaved changes?')) return;
    S.tab = t;
    S.editor = null;
    S.picker = null;
    if (t === 'folders') { loadBrowse(S.browsePath); return; }
    render();
  }
  function renderTabs() {
    clear($tabs);
    TABS.forEach(function (t) {
      var n = 0;
      if (S.state && t[0] === 'tasks') n = S.state.tasks.filter(function (x) { return x.state === 'awaiting_local_approval'; }).length;
      $tabs.appendChild(h('button', {
        type: 'button', class: 'tab', 'data-fid': 'tab-' + t[0], 'aria-current': S.tab === t[0] ? 'page' : null,
        onclick: function () { setTab(t[0]); }
      }, [icon(t[0]), h('span', { text: t[1] }), n ? h('span', { class: 'count', 'aria-label': n + ' waiting for approval', text: String(n) }) : null]));
    });
  }

  function render() {
    var focusId = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.fid : null;
    renderTabs();
    if (!S.state) return;
    clear($main);
    var page, over = null;
    if (S.tab === 'overview') page = viewOverview();
    else if (S.tab === 'folders') { page = viewFolders(); over = S.picker ? pickerPanel() : S.editor ? editorPanel() : null; }
    else if (S.tab === 'tasks') page = viewTasks();
    else page = viewDevices();
    $main.appendChild(page);
    page.inert = $side.inert = !!over;
    if (over) $main.appendChild(over);
    if (focusId) {
      var el = document.querySelector('[data-fid="' + focusId.replace(/[^\w-]/g, '') + '"]');
      if (el) el.focus();
    }
    if (over && !over.contains(document.activeElement)) {
      var first = over.querySelector('input:not(:disabled)') || over.querySelector('button');
      if (first) first.focus();
    }
  }

  // ---------- Overview ----------
  function viewOverview() {
    var st = S.state, ag = st.agent || {}, s = ag.status || {}, sec = st.security || {}, cfg = st.config || {};
    var wrap = h('div');
    var online = ag.running && s.state === 'paired_and_polling';
    var relayHost = String(cfg.relayUrl || '').replace(/^https?:\/\//, '');
    var pcText = !ag.running ? 'Agent stopped' : s.state === 'error' ? 'Agent has a problem' : 'Agent running';
    var relayText = online ? 'Connected' : s.state === 'waiting_for_approval' && ag.running ? 'Waiting for pairing' : 'Not connected';

    function node(ic, title, text) {
      return h('div', { class: 'node' }, [
        h('span', { class: 'nodeicon' }, [icon(ic)]),
        h('div', {}, [h('strong', { text: title }), h('div', { class: 'small', text: text })])
      ]);
    }
    var hero = h('section', { class: 'hero' + (online ? ' online' : ''), 'aria-label': 'Connection' }, [
      h('div', { class: 'bridge' }, [
        node('devices', 'This PC', pcText),
        h('span', { class: 'deck' }),
        node('relay', relayHost || 'Relay', relayText),
        h('span', { class: 'deck' }),
        node('ai', 'ChatGPT or Gemini', 'Uses the folders you share')
      ]),
      s.error ? h('p', { class: 'heroerror', text: s.error }) : null,
      h('div', { class: 'row spread' }, [
        h('span', { class: 'small', text: s.lastPollAt ? 'Last contact with the relay: ' + fmt(s.lastPollAt) : 'No contact with the relay yet' }),
        ag.running
          ? h('button', { type: 'button', class: 'onhero', 'data-fid': 'agent', text: 'Stop agent', onclick: function () { act('POST', '/api/agent/stop'); } })
          : h('button', { type: 'button', class: 'onhero solid', 'data-fid': 'agent', text: 'Start agent', onclick: function () { act('POST', '/api/agent/start'); } })
      ])
    ]);

    var resource = String((S.pairing && S.pairing.resource) || cfg.resource || '');
    var code = S.pairing ? String(S.pairing.pairingCode) : '';
    var pair = h('section', { class: 'card' }, [
      h('h2', { text: 'Connect ChatGPT or Gemini' }),
      h('ol', { class: 'steps' }, [
        h('li', {}, [
          h('strong', { text: 'Add this address as a custom app or connector' }),
          h('div', { class: 'row field' }, [h('span', { class: 'mono grow', text: resource }), copyBtn(resource, 'Copy URL')])
        ]),
        h('li', {}, [
          h('strong', { text: 'Create a pairing code' }),
          S.pairing ? h('div', { class: 'row field codefield' }, [
            h('span', { class: 'code grow', text: code }), copyBtn(code, 'Copy code')
          ]) : null,
          S.pairing ? h('p', { class: 'small muted', text: 'Works once. Expires ' + fmt(S.pairing.expiresAt) + '.' }) : null,
          h('div', { class: 'row' }, [h('button', {
            type: 'button', class: S.pairing ? '' : 'primary', 'data-fid': 'pair', text: S.pairing ? 'Create new code' : 'Create pairing code',
            onclick: function () {
              api('POST', '/api/pairing').then(function (d) { S.pairing = d; render(); })
                .catch(function (e) { if (!S.expired) showMsg(e.message); });
            }
          })])
        ]),
        h('li', {}, [
          h('strong', { text: 'Enter the code on the page that opens' }),
          h('p', { class: 'small muted', text: 'Leave Owner password empty. Never share a code, and never enter one that someone sent you.' })
        ])
      ])
    ]);

    var rules = (st.permissions || []).filter(function (r) { return r.canView; });
    var shells = rules.filter(function (r) { return r.canShell; }).length;
    var share = h('section', { class: 'card' }, [
      h('h2', { text: 'What the AI can use' }),
      h('p', { class: 'big', text: rules.length === 1 ? '1 shared folder' : rules.length + ' shared folders' }),
      h('p', { class: 'small muted', text: !rules.length ? 'Nothing is shared yet, so the AI cannot open any file here.' : 'The AI\u2019s file tools cannot open anything else on this PC.' }),
      shells ? h('div', { class: 'warnbox', text: shells + (shells === 1 ? ' folder allows' : ' folders allow') + ' shell commands, which can reach outside the folder.' }) : null,
      h('div', { class: 'row' }, [h('button', { type: 'button', class: rules.length ? '' : 'primary', 'data-fid': 'gofolders', text: rules.length ? 'Manage folders' : 'Choose folders', onclick: function () { setTab('folders'); } })])
    ]);

    var runnersOff = !!sec.runnersDisabled;
    var manual = sec.localApproval !== 'auto';
    function setting(title, text, state, button) {
      return h('li', {}, [
        h('div', { class: 'grow' }, [h('div', { class: 'row' }, [h('strong', { text: title }), state]), h('div', { class: 'small muted', text: text })]),
        button
      ]);
    }
    var secCard = h('section', { class: 'card' }, [
      h('h2', { text: 'Codex tasks' }),
      h('ul', { class: 'list' }, [
        setting('Task runner', 'Lets ChatGPT hand whole coding tasks to Codex on this PC.', badge(runnersOff ? 'Off' : 'On', runnersOff ? '' : 'ok'),
          h('button', {
            type: 'button', class: runnersOff ? '' : 'danger', 'data-fid': 'runners', text: runnersOff ? 'Turn on' : 'Turn off',
            onclick: function () { act('POST', '/api/security/runners', { disabled: !runnersOff }); }
          })),
        setting('Ask me first', 'Each task waits for your approval in the Tasks tab.', badge(manual ? 'On' : 'Off', manual ? 'ok' : 'warn'),
          h('button', {
            type: 'button', class: manual ? 'danger' : '', 'data-fid': 'approval', text: manual ? 'Turn off' : 'Turn on',
            onclick: function () {
              if (manual && !confirm('Tasks will run without asking you here. Continue?')) return;
              act('POST', '/api/security/local-approval', { mode: manual ? 'auto' : 'manual' });
            }
          }))
      ])
    ]);

    var checks = st.doctor || [];
    var failed = checks.filter(function (d) { return !d.ok; }).length;
    var docs = h('ul', { class: 'list small' });
    checks.forEach(function (d) {
      docs.appendChild(h('li', {}, [
        h('strong', { class: 'checkname' }, [h('span', { class: d.ok ? 'ok-dot' : 'bad-dot', text: d.ok ? '✓ ' : '✗ ' }), d.name]),
        h('span', { class: 'muted grow', text: d.detail || '' })
      ]));
    });
    var details = h('details', { open: S.checksOpen === undefined ? failed > 0 : S.checksOpen }, [
      h('summary', { 'data-fid': 'checks' }, [h('strong', { text: 'System checks' }), badge(failed ? failed + ' to look at' : 'All good', failed ? 'warn' : 'ok')]),
      docs
    ]);
    details.addEventListener('toggle', function () { S.checksOpen = details.open; });

    wrap.appendChild(pageHead('Overview', 'Your PC, the relay and your AI app at a glance.'));
    wrap.appendChild(hero);
    wrap.appendChild(h('div', { class: 'grid' }, [pair, h('div', {}, [share, secCard])]));
    if (checks.length) wrap.appendChild(h('section', { class: 'card' }, [details]));
    return wrap;
  }

  // ---------- Folders ----------
  function ruleForPath(p) {
    var low = String(p).toLowerCase();
    return (S.state.permissions || []).filter(function (r) { return String(r.path).toLowerCase() === low; })[0] || null;
  }

  function openEditor(path, name, rule) {
    S.editor = {
      path: path, name: name || path, rule: rule,
      view: rule ? !!rule.canView : true,
      create: rule ? !!rule.canCreate : false,
      edit: rule ? !!rule.canEdit : false,
      del: rule ? !!rule.canDelete : false,
      shell: rule ? !!rule.canShell : false,
      block: rule ? !(rule.canView || rule.canCreate || rule.canEdit || rule.canDelete || rule.canShell) : false,
      label: rule && rule.label ? rule.label : '',
      dirty: false
    };
    render();
    var f = document.querySelector('[data-fid="ed-view"]');
    if (f && !f.disabled) f.focus();
  }

  function normalizeEditor(ed, changed) {
    // Levels: view < create (new .md/.txt only) < edit < delete/shell.
    if (ed.block) { ed.view = ed.create = ed.edit = ed.del = ed.shell = false; return; }
    if (changed === 'shell' && ed.shell) { ed.edit = true; ed.create = true; ed.view = true; }
    if (changed === 'del' && ed.del) { ed.edit = true; ed.create = true; ed.view = true; }
    if (changed === 'edit' && ed.edit) { ed.create = true; ed.view = true; }
    if (changed === 'create' && ed.create) ed.view = true;
    if (changed === 'create' && !ed.create) { ed.edit = false; ed.del = false; ed.shell = false; }
    if (changed === 'edit' && !ed.edit) { ed.del = false; ed.shell = false; }
    if (changed === 'view' && !ed.view) { ed.create = false; ed.edit = false; ed.del = false; ed.shell = false; }
  }

  // ---------- allowed roots (add folders from the panel) ----------
  function loadPick(path) {
    var url = '/api/pick' + (path ? '?path=' + encodeURIComponent(path) : '');
    return api('GET', url).then(function (d) {
      S.picker = { data: d, typed: d.path || '' };
      render();
    }).catch(function (e) { if (!S.expired) showMsg(e.message); });
  }

  function addRoot(path) {
    api('POST', '/api/roots', { path: path }).then(function (d) {
      S.picker = null;
      showMsg('Added ' + d.added + '. Nothing is shared yet: use "Set access" to choose what the AI may do.', true);
      return refresh(true).then(function () { return loadBrowse(''); }).then(function () { openEditor(d.added, String(d.added).split(/[\\/]+/).filter(Boolean).pop() || d.added, ruleForPath(d.added)); });
    }).catch(function (e) { if (!S.expired) showMsg(e.message); });
  }

  function removeRoot(path) {
    if (!confirm('Remove ' + path + ' from this list? No files are deleted.')) return;
    api('POST', '/api/roots/remove', { path: path }).then(function () {
      showMsg('Removed ' + path + '.', true);
      return refresh(true).then(function () { return loadBrowse(''); });
    }).catch(function (e) { if (!S.expired) showMsg(e.message); });
  }

  function pickerPanel() {
    var p = S.picker, d = p.data || {};
    var close = function () { S.picker = null; render(); };
    var input = h('input', { type: 'text', 'aria-label': 'Folder path', 'data-fid': 'pick-path', placeholder: 'C:\\Users\\you\\Documents', value: p.typed || '' });
    input.addEventListener('input', function () { p.typed = input.value; });
    input.addEventListener('keydown', function (ev) { if (ev.key === 'Enter' && input.value.trim()) loadPick(input.value.trim()); });
    var list = h('ul', { class: 'list rows' });
    var entries = d.entries || [];
    if (!entries.length) list.appendChild(h('li', {}, [h('span', { class: 'muted', text: 'No sub-folders here.' })]));
    entries.forEach(function (en) {
      list.appendChild(h('li', { class: en.isLink ? 'greyed' : '' }, [
        icon(d.path ? 'folders' : 'devices', 'tint'),
        h('div', { class: 'grow' }, [en.isLink
          ? h('span', { text: en.name + ' (link)' })
          : h('button', { type: 'button', class: 'link', text: en.name, 'aria-label': 'Open ' + en.name, onclick: function () { loadPick(en.path); } })]),
        en.isLink || !d.path ? null : h('button', { type: 'button', text: 'Add', 'aria-label': 'Add ' + en.name, onclick: function () { addRoot(en.path); } })
      ]));
    });
    return drawer('Add a folder', '', [
      h('p', { class: 'small muted', text: 'Adding a folder shares nothing yet. You choose the access next.' }),
      h('div', { class: 'row' }, [
        h('div', { class: 'grow' }, [input]),
        h('button', { type: 'button', text: 'Open', onclick: function () { if (input.value.trim()) loadPick(input.value.trim()); } })
      ]),
      h('div', { class: 'row' }, [
        d.path ? h('button', { type: 'button', text: 'All drives', onclick: function () { loadPick(''); } }) : null,
        d.parent ? h('button', { type: 'button', text: '↑ Up', onclick: function () { loadPick(d.parent); } }) : null,
        d.path && d.parent ? h('button', { type: 'button', class: 'primary', text: 'Add this folder', onclick: function () { addRoot(d.path); } }) : null
      ]),
      list,
      d.truncated ? h('p', { class: 'small muted', text: 'Only the first folders are listed. Type the path above instead.' }) : null
    ], close);
  }

  function viewFolders() {
    var wrap = h('div');
    var cfg = (S.state && S.state.config) || {};
    var b = S.browse;
    var atTop = !b || !b.path;
    var addBtn = h('button', { type: 'button', class: 'primary', 'data-fid': 'add-folder', text: '+ Add folder', onclick: function () { loadPick(''); } });
    wrap.appendChild(pageHead('Folders', 'Nothing is shared until you set access. A subfolder can have its own rule.', addBtn));
    var card = h('section', { class: 'card' });

    if (!atTop) {
      var crumbs = h('nav', { class: 'crumbs', 'aria-label': 'Folder path' });
      crumbs.appendChild(h('button', { type: 'button', text: 'All folders', onclick: function () { loadBrowse(''); } }));
      // Start the trail at the allowed root that contains this folder; folders above it cannot be opened.
      var path = String(b.path);
      var sepc = path.indexOf('\\') >= 0 ? '\\' : '/';
      var roots = (cfg.allowedRoots || []).map(function (r) {
        return String(r).replace(/[\\/]+$/, '');
      });
      var root = roots.filter(function (r) {
        var lp = path.toLowerCase(), lr = r.toLowerCase();
        return lp === lr || lp.indexOf(lr + sepc) === 0;
      }).sort(function (x, y) { return y.length - x.length; })[0];
      if (root) {
        var rootName = root.split(/[\\/]+/).filter(Boolean).pop() || root;
        var acc = root;
        crumbs.appendChild(h('span', { class: 'sep', text: '›' }));
        crumbs.appendChild(h('button', { type: 'button', text: rootName, title: root, onclick: function () { loadBrowse(root); } }));
        path.slice(root.length).split(/[\\/]+/).filter(Boolean).forEach(function (p) {
          acc = acc + sepc + p;
          var full = acc;
          crumbs.appendChild(h('span', { class: 'sep', text: '›' }));
          crumbs.appendChild(h('button', { type: 'button', text: p, onclick: function () { loadBrowse(full); } }));
        });
      }
      card.appendChild(crumbs);
      card.appendChild(h('div', { class: 'row spread' }, [
        h('span', { class: 'small muted mono', text: b.path }),
        h('button', { type: 'button', text: 'Set access for this folder', onclick: function () { openEditor(b.path, path.split(/[\\/]+/).filter(Boolean).pop() || path, ruleForPath(b.path)); } })
      ]));
    }

    var list = h('ul', { class: 'list rows' });
    if (!b) list.appendChild(h('li', {}, [h('span', { class: 'muted', text: 'Loading…' })]));
    else if (!b.entries || !b.entries.length) {
      list.appendChild(h('li', {}, [h('span', { class: 'muted', text: atTop ? 'No folders yet. Press “+ Add folder” to choose the first one.' : 'No sub-folders here.' })]));
    } else {
      b.entries.forEach(function (en) {
        var low = String(en.path).toLowerCase();
        var info = [];
        if (en.isLink) info.push(h('span', { class: 'small muted', text: 'Link: share the real folder instead' }));
        else if (en.effective && en.effective.from && String(en.effective.from).toLowerCase() !== low) {
          info.push(h('span', { class: 'small muted', text: 'from ' + en.effective.from }));
        }
        var extra = atTop && (cfg.extraRoots || []).some(function (r) { return String(r).toLowerCase() === low; });
        var name = String(en.path).split(/[\\/]+/).filter(Boolean).pop() || en.name;
        list.appendChild(h('li', { class: en.isLink ? 'greyed' : '' }, [
          icon('folders', en.effective && en.effective.view ? 'tint shared' : 'tint'),
          h('div', { class: 'grow' }, [
            en.isLink
              ? h('span', { text: name })
              : h('button', { type: 'button', class: 'link', text: name, 'aria-label': 'Open ' + name, onclick: function () { loadBrowse(en.path); } }),
            atTop ? h('div', { class: 'small muted mono', text: en.path }) : null,
            info.length ? h('div', {}, info) : null
          ]),
          accessBadge(en.effective),
          h('div', { class: 'row' }, [
            h('button', { type: 'button', text: 'Set access', 'aria-label': 'Set access for ' + name, onclick: function () { openEditor(en.path, name, en.rule); } }),
            extra ? h('button', { type: 'button', class: 'danger', text: 'Remove', 'aria-label': 'Remove ' + name + ' from this list', onclick: function () { removeRoot(en.path); } }) : null
          ])
        ]));
      });
    }
    card.appendChild(list);
    if (b && b.truncated) card.appendChild(h('p', { class: 'small muted', text: 'Only the first folders are listed.' }));
    wrap.appendChild(card);

    // rules table
    var rules = S.state.permissions || [];
    var rc = h('section', { class: 'card' }, [h('h2', { text: 'All access rules' })]);
    if (!rules.length) rc.appendChild(h('p', { class: 'muted', text: 'No rules yet, so nothing is shared.' }));
    else {
      var tb = h('tbody');
      rules.forEach(function (r) {
        tb.appendChild(h('tr', {}, [
          h('td', {}, [r.label ? h('strong', { text: r.label }) : null, h('div', { class: 'small muted mono', text: r.path })]),
          h('td', {}, [accessBadge(ruleAccess(r))]),
          h('td', { class: 'small muted', text: fmt(r.updatedAt) }),
          h('td', {}, [h('div', { class: 'row end' }, [
            h('button', {
              type: 'button', text: 'Edit', 'aria-label': 'Edit rule for ' + r.path,
              onclick: function () { openEditor(r.path, r.label || String(r.path).split(/[\\/]+/).filter(Boolean).pop() || r.path, r); }
            }),
            h('button', { type: 'button', class: 'danger', text: 'Remove', 'aria-label': 'Remove rule for ' + r.path, onclick: function () { removeRule(r); } })
          ])])
        ]));
      });
      rc.appendChild(h('div', { class: 'tablewrap' }, [h('table', {}, [
        h('thead', {}, [h('tr', {}, ['Folder', 'Access', 'Updated', ''].map(function (t) { return h('th', { text: t }); }))]),
        tb
      ])]));
    }
    wrap.appendChild(rc);
    return wrap;
  }

  function removeRule(r) {
    if (!confirm('Remove the rule for ' + r.path + '? The folder will use the rule of the folder above it.')) return;
    if (S.editor && S.editor.rule && S.editor.rule.id === r.id) S.editor = null;
    api('DELETE', '/api/permissions/' + encodeURIComponent(r.id)).then(function () {
      showMsg('Rule removed.', true);
      return refresh(true).then(function () { if (S.tab === 'folders') return loadBrowse(S.browsePath); });
    }).catch(function (e) { if (!S.expired) showMsg(e.message); });
  }

  function editorPanel() {
    var ed = S.editor;
    var close = function () {
      if (ed.dirty && !confirm('Discard unsaved changes?')) return;
      S.editor = null;
      render();
    };
    function box(key, title, text, risky) {
      var input = h('input', { type: 'checkbox', id: 'ed-' + key, 'data-fid': 'ed-' + key, disabled: key !== 'block' && ed.block ? true : null });
      input.checked = !!ed[key];
      input.addEventListener('change', function () {
        ed[key] = input.checked; ed.dirty = true; normalizeEditor(ed, key);
        if (key === 'block' && !ed.block && !ed.view) ed.view = true;
        render();
      });
      return h('label', { class: 'option' + (ed[key] ? ' on' : '') + (risky ? ' risky' : ''), for: 'ed-' + key }, [
        input, h('span', {}, [h('strong', { text: title }), h('span', { class: 'small muted', text: text })])
      ]);
    }
    var label = h('input', { type: 'text', id: 'ed-label', 'data-fid': 'ed-label', maxlength: '120', value: ed.label });
    label.addEventListener('input', function () { ed.label = label.value; ed.dirty = true; });

    return drawer('Access for ' + ed.name, ed.path, [
      h('div', { class: 'options' }, [
        box('view', 'View', 'List, read and search files'),
        box('create', 'Create new files', 'New .md and .txt files only. Existing files are never changed.'),
        box('edit', 'Edit', 'Change existing files'),
        box('del', 'Delete', 'Let shell commands and Codex tasks delete files', true),
        box('shell', 'Run shell commands', 'Runs with your full Windows rights', true)
      ]),
      ed.shell ? h('div', { class: 'warnbox', role: 'alert', text: SHELL_WARN }) : null,
      h('div', { class: 'options' }, [box('block', 'Block this folder', 'Hide it even when the folder above it is shared')]),
      h('label', { class: 'field-label', for: 'ed-label', text: 'Label (optional)' }),
      label,
      h('div', { class: 'row drawerfoot' }, [
        h('button', { type: 'button', class: 'primary', text: 'Save access', onclick: saveEditor }),
        h('button', { type: 'button', text: 'Cancel', onclick: close }),
        ed.rule ? h('button', { type: 'button', class: 'danger', text: 'Remove rule', title: 'The folder will use the rule of the folder above it', onclick: function () { removeRule(ed.rule); } }) : null
      ])
    ], close);
  }

  function saveEditor() {
    var ed = S.editor;
    if (!ed.block && !ed.view && !ed.create && !ed.edit && !ed.del && !ed.shell) {
      showMsg('Tick at least one permission, or choose Block this folder.');
      return;
    }
    if (ed.shell && !confirm('Enable shell commands for ' + ed.path + '?\n\n' + SHELL_WARN)) return;
    var body = { path: ed.path, view: !!ed.view, create: !!ed.create, edit: !!ed.edit, delete: !!ed.del, shell: !!ed.shell };
    if (ed.label.trim()) body.label = ed.label.trim();
    api('POST', '/api/permissions', body).then(function () {
      S.editor = null;
      showMsg('Saved.', true);
      return refresh(true).then(function () { return loadBrowse(S.browsePath); });
    }).catch(function (e) { if (!S.expired) showMsg(e.message); });
  }

  // ---------- Tasks ----------
  function viewTasks() {
    var tasks = S.state.tasks || [];
    var card = h('section', { class: 'card' });
    var page = h('div', {}, [pageHead('Tasks', 'Coding work ChatGPT handed to Codex on this PC. Your project changes only after you apply a result.'), card]);
    if (!tasks.length) { card.appendChild(h('p', { class: 'muted', text: 'No tasks yet.' })); return page; }
    var list = h('ul', { class: 'list' });
    tasks.forEach(function (t) {
      var first = String(t.prompt || '').split(/\r?\n/)[0];
      if (first.length > 200) first = first.slice(0, 200) + '…';
      var canCancel = ['running', 'queued', 'awaiting_local_approval'].indexOf(t.state) >= 0;
      list.appendChild(h('li', {}, [
        h('div', { class: 'grow' }, [
          h('div', { class: 'row' }, [badge(String(t.state).replace(/_/g, ' '), stateKind(t.state)), h('strong', { text: first || '(empty prompt)' })]),
          h('div', { class: 'small muted mono', text: t.sourceRoot || '' }),
          h('div', { class: 'small muted', text: 'Created ' + fmt(t.createdAt) + ' · Updated ' + fmt(t.updatedAt) }),
          t.error ? h('div', { class: 'small bad-dot', text: t.error }) : null
        ]),
        h('div', { class: 'row' }, [
          t.state === 'awaiting_local_approval' ? h('button', { type: 'button', class: 'primary', text: 'Approve', onclick: function () { act('POST', '/api/tasks/' + encodeURIComponent(t.id) + '/approve-local'); } }) : null,
          canCancel ? h('button', { type: 'button', text: 'Cancel', onclick: function () { act('POST', '/api/tasks/' + encodeURIComponent(t.id) + '/cancel'); } }) : null
        ])
      ]));
    });
    card.appendChild(list);
    return page;
  }

  // ---------- Devices ----------
  function viewDevices() {
    var devs = S.state.devices || [];
    var card = h('section', { class: 'card' });
    var page = h('div', {}, [pageHead('Devices', 'Computers paired with the relay.'), card]);
    if (!devs.length) { card.appendChild(h('p', { class: 'muted', text: 'No devices paired yet.' })); return page; }
    var list = h('ul', { class: 'list' });
    devs.forEach(function (d) {
      var id = encodeURIComponent(d.id);
      list.appendChild(h('li', {}, [
        h('div', { class: 'grow' }, [
          h('div', { class: 'row' }, [h('strong', { text: d.name || d.id }), badge(d.status, stateKind(d.status))]),
          h('div', { class: 'small muted', text: 'Paired ' + fmt(d.pairedAt) + ' · Last seen ' + fmt(d.lastSeenAt) })
        ]),
        h('div', { class: 'row' }, [
          d.status === 'active' ? h('button', { type: 'button', text: 'Pause', onclick: function () { act('POST', '/api/devices/' + id + '/pause'); } }) : null,
          d.status === 'paused' ? h('button', { type: 'button', text: 'Resume', onclick: function () { act('POST', '/api/devices/' + id + '/resume'); } }) : null,
          d.status !== 'revoked' ? h('button', {
            type: 'button', class: 'danger', text: 'Revoke',
            onclick: function () { if (confirm('Revoke "' + (d.name || d.id) + '"? It will need to pair again.')) act('POST', '/api/devices/' + id + '/revoke'); }
          }) : null
        ])
      ]));
    });
    card.appendChild(list);
    return page;
  }

  // ---------- start ----------
  renderTabs();
  refresh(true);
  schedule();
})();
