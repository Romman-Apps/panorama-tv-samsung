/// <reference path="../../index.d.ts" />

/*
 * Samsung (Tizen) TV app: shows the console's HDMI picture full screen inside the app (tizen.tvwindow, public
 * privilege, behind the page) and draws the Arabic lines and the mission sent by the iPhone app on top.
 *
 * Network: a Tizen web app can't listen for connections, so here the TV connects to the phone. The phone runs a
 * WebSocket server on port 47812 while the TV is paired (Camera mode open). The TV looks for it on its own
 * subnet, last phone address first. Same JSON messages as the Android TV app (TVReceiver/README.md):
 *   TV → phone  {"type":"hello","code":"123456","device":"Samsung TV","version":1}
 *   phone → TV  {"type":"ok"} or {"type":"error","message":"…"}
 *   phone → TV  show (text) · hide · mission (text, null hides) · test · ping
 *   TV → phone  pong · overlay (allowed: true; the boxes are part of the app, no permission needed)
 *
 * ES5 only: older Samsung TVs have old web engines.
 */
(function () {
  'use strict';

  var PORT = 47812;
  var VERSION = 1;
  var SCAN_BATCH = 16;        // addresses tried at once (fewer: each missing address makes the TV ask the network)
  var ROUND_PAUSE = 4000;     // rest between rounds: the TV's browser has a limit on half-open connections, and
                              // addresses that don't exist take seconds to fail, so non-stop sweeps can queue
                              // the phone's address behind them (seen on a UA43DU7000: it only connected after a restart)
  // An iPhone on Wi-Fi power saving can take over a second to answer: with 1 s the TV sometimes gave up just before
  // the phone answered, so pairing worked only sometimes (1 Dec test). The phone's known address gets twice this.
  var SCAN_TIMEOUT = 2500;

  var socket = null;          // the connection to the phone, once it accepted our code
  var trying = [];            // connections being tried while looking for the phone
  var scanTimer = null;
  var knownIps = [];          // the phone's typed or last address: tried again with every group of addresses
  var hideTestTimer = null;
  var hideMissionTimer = null;
  var playing = false;
  var mode = 'setup';         // 'setup' (pair / choose HDMI), 'playing' (the game), 'menu' (Back over the game)
  var badgeTimer = null;
  var myIp = null;
  var rejected = null;        // the phone answered but refused our code: keep saying so until it's scanned again

  function $(id) { return document.getElementById(id); }
  function store(key, value) { try { if (value === undefined) return localStorage.getItem(key); localStorage.setItem(key, value); } catch (e) {} return null; }

  function pairingCode() {
    var code = store('code');
    if (!code) {
      code = String(Math.floor(100000 + Math.random() * 900000));
      store('code', code);
    }
    return code;
  }

  function setStatus(text, ok) {
    $('status').textContent = text;
    $('status').className = ok ? 'ok' : '';
  }

  /** Page look for the mode: setup screens, the game (page see-through), or the menu over the game. */
  function applyMode() {
    var c = mode === 'playing' ? 'playing' : mode === 'menu' ? 'menu' : '';
    if (socket) c += ' linked';
    else if (mode === 'playing') c += ' noPhone';
    if (mode === 'playing' && badgeTimer) c += ' showBadge';
    document.body.className = c.replace(/^ /, '');
    document.documentElement.className = mode === 'setup' ? '' : 'playing';
    $('menuPhone').textContent = socket ? '✓ الجوال متصل' : 'الجوال غير متصل: افتح التطبيق على الجوال';
  }

  // Text size and place of the Arabic line (menu): just above the game's English line by default, or the top.
  var SIZES = { s: 'صغير', m: 'متوسط', l: 'كبير' };
  function applyLineStyle() {
    var size = store('size') || 'm';
    var top = store('pos') === 'top';
    $('line').className = 'box size-' + size + (top ? ' pos-top' : '');
    $('sizeValue').textContent = SIZES[size] || SIZES.m;
    $('posValue').textContent = top ? 'أعلى الشاشة' : 'فوق ترجمة اللعبة';
  }

  // ---------------------------------------------------------------------------------------------- Overlay boxes

  function showLine(text) {
    var box = $('line');
    if (!text) { box.style.display = 'none'; return; }
    box.textContent = text;
    box.style.display = 'block';
  }

  function showMission(text) {
    if (hideMissionTimer) { clearTimeout(hideMissionTimer); hideMissionTimer = null; }
    var box = $('mission');
    if (!text) { box.style.display = 'none'; return; }
    box.innerHTML = '';
    var label = document.createElement('b');
    label.textContent = 'المهمة: ';
    box.appendChild(label);
    box.appendChild(document.createTextNode(text));
    box.style.display = 'block';
  }

  /** Both boxes for 5 seconds, so the player sees where they appear over the game. */
  function showTest() {
    showLine('مرحباً! هذا نص تجريبي فوق اللعبة');
    if (hideTestTimer) clearTimeout(hideTestTimer);
    hideTestTimer = setTimeout(function () { showLine(null); }, 5000);
    if ($('mission').style.display !== 'block') {
      showMission('اذهب إلى الموقع المحدد');
      hideMissionTimer = setTimeout(function () { showMission(null); hideMissionTimer = null; }, 5000);
    }
  }

  // ---------------------------------------------------------------------------------------------- HDMI picture

  function hasTizen() { return typeof tizen !== 'undefined' && tizen.tvwindow && tizen.systeminfo; }

  /** Buttons for the connected HDMI inputs ("HDMI 1", "HDMI 2"…). */
  /** Checks the HDMI inputs again every 3 s while the setup screen is up: a cable plugged in or a console
   *  switched on after the app opened appears without restarting the app. */
  function watchSources() {
    setInterval(function () {
      if (!playing && hasTizen()) {
        tizen.systeminfo.getPropertyValue('VIDEOSOURCE', function (info) {
          var count = (info.connected || []).filter(function (s) { return s.type === 'HDMI'; }).length;
          if (count !== watchSources.count) { watchSources.count = count; listSources(); }
        }, function () {});
      }
    }, 3000);
  }

  function listSources() {
    var box = $('sources');
    box.innerHTML = '';
    if (!hasTizen()) { box.textContent = 'HDMI: available on the TV only.'; return; }
    tizen.systeminfo.getPropertyValue('VIDEOSOURCE', function (info) {
      var hdmi = (info.connected || []).filter(function (s) { return s.type === 'HDMI'; });
      if (!hdmi.length) {
        box.innerHTML = '<div class="empty">لا يوجد جهاز متصل بمدخل HDMI. شغّل جهاز الألعاب.</div>';
        $('menuSources').innerHTML = '';
        return;
      }
      var menuBox = $('menuSources');
      menuBox.innerHTML = '';
      var current = store('hdmi');
      hdmi.forEach(function (source) {
        var button = document.createElement('button');
        button.className = 'src';
        var name = document.createElement('b'); name.textContent = 'HDMI ' + source.number;
        var note = document.createElement('span'); note.textContent = 'متصل';
        button.appendChild(name); button.appendChild(note);
        button.onclick = function () { play(source); };
        box.appendChild(button);
        var row = document.createElement('button');
        row.className = 'row';
        row.textContent = 'مصدر الصورة';
        var value = document.createElement('span');
        value.textContent = 'HDMI ' + source.number + (String(source.number) === current ? ' ✓' : '');
        row.appendChild(value);
        row.onclick = function () { play(source); };
        menuBox.appendChild(row);
      });
      var saved = store('hdmi');
      var first = box.querySelector('button');
      hdmi.forEach(function (source, index) {
        if (String(source.number) === saved) first = box.querySelectorAll('button')[index];
      });
      if (first && mode === 'setup') first.focus();
      // Like the TV's own input switch: the console's input from last time starts by itself; the first time, a
      // single connected device starts by itself too.
      // Only once the phone is connected: until then the setup screen (QR code) must stay up so the user can pair.
      if (!playing && !listSources.autoStarted && socket) {
        if (saved) {
          hdmi.forEach(function (source) { if (String(source.number) === saved) { listSources.autoStarted = true; play(source); } });
        } else if (hdmi.length === 1) {
          listSources.autoStarted = true; play(hdmi[0]);
        }
      }
    }, function () { box.textContent = 'تعذّر قراءة مداخل HDMI.'; });
  }

  /** The console's picture full screen, behind the page; the page turns transparent except the boxes. */
  function play(source) {
    if (playing && store('hdmi') === String(source.number)) { showGame(); return; }   // already on this input
    store('hdmi', String(source.number));
    tizen.tvwindow.setSource(source, function () {
      var rect = ['0px', '0px', window.innerWidth + 'px', window.innerHeight + 'px'];
      tizen.tvwindow.show(function () {
        playing = true;
        showGame();
      }, function (e) {
        setStatus('هذا التلفزيون لا يسمح بعرض HDMI داخل التطبيق: ' + e.message);
      }, rect, 'MAIN', 'BEHIND');
    }, function (e) {
      setStatus('تعذّر فتح مدخل HDMI: ' + e.message);
    }, 'MAIN');
  }

  /** The game full screen; the "phone not connected" card while the phone isn't connected. */
  function showGame() {
    var entering = mode !== 'playing';
    mode = 'playing';
    if (entering && !badgeTimer) {                     // small "بانوراما TV" label for 4 s when the game appears
      badgeTimer = setTimeout(function () { badgeTimer = null; applyMode(); }, 4000);
    }
    applyMode();
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
  }

  /** Back key while playing: the menu over the game (HDMI keeps playing behind it). */
  function showMenu() {
    mode = 'menu';                                     // the game stays visible behind the menu
    applyMode();
    applyLineStyle();
    listSources();
    $('backToGame').focus();
  }

  // ---------------------------------------------------------------------------------------------- Finding the phone

  function getMyIp(done) {
    try {
      if (typeof webapis !== 'undefined' && webapis.network && webapis.network.getIp) {
        var ip = webapis.network.getIp();
        if (ip) { done(ip); return; }
      }
    } catch (e) {}
    if (hasTizen()) {
      tizen.systeminfo.getPropertyValue('WIFI_NETWORK', function (w) {
        if (w && w.ipAddress) { done(w.ipAddress); return; }
        tizen.systeminfo.getPropertyValue('ETHERNET_NETWORK', function (e) { done(e && e.ipAddress); }, function () { done(null); });
      }, function () { done(null); });
      return;
    }
    done(null);
  }

  function candidates() {
    var list = [];
    var last = store('phoneIp');
    if (last) list.push(last);
    if (myIp) {
      // Routers hand out nearby addresses, so try the ones closest to the TV's own first (.104 → .103, .105, ...).
      var prefix = myIp.split('.').slice(0, 3).join('.') + '.';
      var own = parseInt(myIp.split('.')[3], 10) || 0;
      for (var d = 1; d < 255; d++) {
        var ups = [own - d, own + d];
        for (var k = 0; k < 2; k++) {
          var n = ups[k];
          if (n < 1 || n > 254) continue;
          var ip = prefix + n;
          if (ip !== last) list.push(ip);
        }
      }
    }
    var manual = store('manualPhoneIp');
    if (manual && list.indexOf(manual) < 0) list.unshift(manual);
    return list;
  }

  function stopTrying() {
    trying.forEach(function (ws) { try { ws.onclose = null; ws.close(); } catch (e) {} });
    trying = [];
    if (scanTimer) { clearTimeout(scanTimer); scanTimer = null; }
  }

  function scan() {
    stopTrying();
    if (socket) return;
    getMyIp(function (ip) {
      myIp = ip;
      $('info').textContent = 'TV ' + (ip || '?') + ' · code ' + pairingCode();
      $('codeText').textContent = pairingCode().replace(/^(\d{3})(\d{3})$/, '$1 $2');
      drawQR();
      var list = candidates();
      if (!list.length) { setStatus('التلفزيون غير متصل بالشبكة.'); scanTimer = setTimeout(scan, 5000); return; }
      setStatus(rejected ? 'وجدنا الجوال لكن الرمز تغيّر: امسح رمز QR الظاهر هنا مرة أخرى.' :
                store('phoneIp') ? 'يبحث عن الجوال… افتح تطبيق الآيفون على شاشة التلفزيون.' : 'امسح رمز QR بتطبيق الآيفون، ثم انتظر ١٥–٢٠ ثانية.');
      // The phone's known addresses (typed, or last time's) get a round of their own first.
      var known = [store('manualPhoneIp'), store('phoneIp')].filter(function (ip, i, all) { return ip && all.indexOf(ip) === i; });
      knownIps = known;
      tryBatch(list, 0, known.length);
    });
  }

  function tryBatch(list, start, size) {
    if (socket) return;
    if (start >= list.length) { scanTimer = setTimeout(scan, ROUND_PAUSE); return; }   // round done: rest, start again
    var batch = list.slice(start, start + (size || SCAN_BATCH));
    var next = start + batch.length;           // before the known address is added below
    // The phone's known address is tried again with every group, not only at the start of a round: a phone that
    // missed the first try (still starting, Wi-Fi asleep) was found only after the whole round, 40-50 s later
    // (1 Dec test: 3 to 50 seconds). Not twice at the same time.
    knownIps.forEach(function (ip) { if (batch.indexOf(ip) < 0) batch.push(ip); });
    batch = batch.filter(function (ip) {
      return !trying.some(function (ws) { return ws.ip === ip && ws.readyState <= 1; });
    });
    batch.forEach(tryPhone);
    scanTimer = setTimeout(function () {
      // Close only the addresses that didn't answer. One that opened is the phone (or a busy one): it gets time to
      // reply to our hello, because a phone on Wi-Fi power saving can take more than a second.
      trying = trying.filter(function (ws) {
        if (ws === socket || ws.opened) return true;
        try { ws.onclose = null; ws.close(); } catch (e) {}
        return false;
      });
      tryBatch(list, next);
    }, size ? 2 * SCAN_TIMEOUT : SCAN_TIMEOUT);       // the known address gets 2 s on its own
  }

  function tryPhone(ip) {
    var ws;
    try { ws = new WebSocket('ws://' + ip + ':' + PORT); } catch (e) { return; }
    ws.ip = ip;
    trying.push(ws);
    ws.onopen = function () {
      ws.opened = true;
      // The TV's own code (from its QR code) and, if typed, the phone's code (connection details on the phone).
      ws.send(JSON.stringify({ type: 'hello', code: pairingCode(), phoneCode: store('phoneCode') || '', device: 'Samsung TV',
                               version: VERSION }));
    };
    ws.onmessage = function (event) {
      var message;
      try { message = JSON.parse(event.data); } catch (e) { return; }
      if (ws !== socket) {
        if (message.type === 'ok') adopt(ws, ip);
        else if (message.type === 'error') {
          rejected = ip;
          setStatus('وجدنا الجوال لكن الرمز تغيّر: امسح رمز QR الظاهر هنا مرة أخرى.');
          ws.close();
        }
        return;
      }
      handle(message);
    };
    ws.onerror = function () {};
  }

  function adopt(ws, ip) {
    rejected = null;
    socket = ws;
    trying = trying.filter(function (other) { return other !== ws; });
    stopTrying();
    store('phoneIp', ip);
    setStatus('متصل بالجوال ✓  اختر مدخل HDMI والعب.', true);
    if (playing && mode === 'setup') showGame();     // paired again from the menu's QR screen: back to the game
    else applyMode();
    send({ type: 'overlay', allowed: true });
    if (!playing) listSources();   // phone connected: now the console's input can start by itself
    ws.onclose = function () {
      socket = null;
      showLine(null);
      showMission(null);
      setStatus('انقطع الاتصال بالجوال. يبحث من جديد…');
      applyMode();
      setTimeout(scan, 1000);
    };
  }

  function send(message) {
    if (socket && socket.readyState === 1) socket.send(JSON.stringify(message));
  }

  function handle(message) {
    switch (message.type) {
      case 'show': showLine(message.text); break;
      case 'hide': showLine(null); break;
      case 'mission': showMission(message.text); break;
      case 'test': showTest(); break;
      case 'ping': send({ type: 'pong' }); break;
    }
  }

  // ---------------------------------------------------------------------------------------------- QR code, keys

  function drawQR() {
    var name = 'Samsung TV';
    try { if (typeof webapis !== 'undefined' && webapis.productinfo) name = 'Samsung ' + webapis.productinfo.getModel(); } catch (e) {}
    var text = 'rommantv://pair?mode=ws&code=' + pairingCode() + '&name=' + encodeURIComponent(name) +
      (myIp ? '&host=' + myIp : '');
    if (text === drawQR.last) return;
    drawQR.last = text;
    var qr = qrcode(0, 'M');
    qr.addData(text);
    qr.make();
    $('qr').innerHTML = qr.createImgTag(8, 0);
  }

  function setUpKeys() {
    try {
      ['MediaPlayPause', 'ColorF0Red'].forEach(function (key) { tizen.tvinputdevice.registerKey(key); });
    } catch (e) {}
    document.addEventListener('keydown', function (event) {
      // Only what is on screen: the hidden "connect" button of the typed-address box used to trap the focus.
      var focusable = Array.prototype.slice.call(document.querySelectorAll('button, #manual.open input'))
        .filter(function (el) { return el.offsetParent !== null; });
      var index = focusable.indexOf(document.activeElement);
      switch (event.keyCode) {
        case 10009:                                   // Back: menu over the game; on the menu, back to the game
          event.preventDefault();
          if (mode === 'playing') showMenu();
          else if (mode === 'menu' || (mode === 'setup' && playing)) showGame();
          break;
        // Right-to-left page: buttons run from right to left, so LEFT and DOWN go to the next one,
        // RIGHT and UP to the previous one.
        case 37: case 40:                             // left / down
          if (focusable.length) focusable[Math.min(focusable.length - 1, index + 1)].focus();
          break;
        case 39: case 38:                             // right / up
          if (focusable.length) focusable[Math.max(0, index - 1)].focus();
          break;
      }
    });
  }

  // The TV's on-screen keyboard scrolls the page up to show the typed field and leaves it there after it closes
  // (1 Dec test: the QR card was cut off at the top). The page is exactly one screen: always back to the top.
  function resetScroll() {
    try { window.scrollTo(0, 0); } catch (e) {}
    document.documentElement.scrollTop = 0;
    document.body.scrollTop = 0;
    // Any box the keyboard scrolled (hidden overflow can still be scrolled to show a focused field).
    var all = document.querySelectorAll('div, section, main');
    for (var i = 0; i < all.length; i++) {
      if (all[i].scrollTop) all[i].scrollTop = 0;
      if (all[i].scrollLeft) all[i].scrollLeft = 0;
    }
  }

  window.onload = function () {
    $('testButton').onclick = showTest;
    ['manualIp', 'manualCode'].forEach(function (id) {
      $(id).addEventListener('blur', function () { setTimeout(resetScroll, 300); });
    });
    window.addEventListener('resize', function () { setTimeout(resetScroll, 300); });   // keyboard closed
    window.addEventListener('scroll', function () { if (!document.querySelector('#manual.open')) resetScroll(); });
    // Typed phone address and code (when the automatic search doesn't find the phone, e.g. another network range).
    $('manualButton').onclick = function () {
      $('manual').className = 'open';
      $('manualIp').value = store('manualPhoneIp') || '';
      $('manualCode').value = store('phoneCode') || '';
      $('manualIp').focus();
    };
    $('manualSave').onclick = function () {
      var ip = $('manualIp').value.replace(/[^0-9.]/g, '');
      var code = $('manualCode').value.replace(/[^0-9]/g, '');
      if (!/^\d+\.\d+\.\d+\.\d+$/.test(ip)) { setStatus('عنوان الجوال غير صحيح.'); return; }
      store('manualPhoneIp', ip);
      store('phoneCode', code);
      $('manual').className = '';
      if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
      resetScroll();
      setTimeout(resetScroll, 300);
      if (socket) { try { socket.close(); } catch (e) {} socket = null; }
      scan();
    };
    function exitApp() {
      try { tizen.tvwindow.hide(function () {}, function () {}, 'MAIN'); } catch (e) {}
      try { tizen.application.getCurrentApplication().exit(); } catch (e) {}
    }
    $('exitButton').onclick = exitApp;
    $('exitButton2').onclick = exitApp;
    $('menuExit').onclick = exitApp;
    $('backToGame').onclick = showGame;
    // QR screen while the game keeps playing behind it (to pair a phone again); Back returns to the game.
    $('pairButton').onclick = function () {
      mode = 'setup';
      applyMode();
      var first = document.querySelector('#pairPage button, #sourcePage button');
      if (first && first.offsetParent !== null) first.focus();
    };
    $('menuTest').onclick = function () { showGame(); showTest(); };
    $('sizeButton').onclick = function () {
      var next = { s: 'm', m: 'l', l: 's' }[store('size') || 'm'];
      store('size', next); applyLineStyle(); showLine($('line').textContent || 'مثال على حجم الخط');
    };
    $('posButton').onclick = function () {
      store('pos', store('pos') === 'top' ? 'above' : 'top'); applyLineStyle();
    };
    applyLineStyle();
    applyMode();
    setUpKeys();
    listSources();
    watchSources();
    scan();
  };
})();
