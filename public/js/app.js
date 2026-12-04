// Small enhancements; every page still works without JavaScript.
(function () {
  var root = document.documentElement;

  // theme toggle
  document.querySelectorAll('[data-theme-toggle]').forEach(function (b) {
    b.addEventListener('click', function () {
      var next = root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
      root.setAttribute('data-theme', next);
      try { localStorage.setItem('theme', next); } catch (e) {}
    });
  });

  // show / hide secrets (codes, passwords)
  document.querySelectorAll('[data-reveal]').forEach(function (b) {
    var box = document.getElementById(b.getAttribute('data-reveal'));
    if (!box) return;
    var real = box.textContent;
    box.textContent = real.replace(/[^\n]/g, '•').replace(/•{12,}/g, '••••••••••••');
    b.addEventListener('click', function () {
      var hidden = b.getAttribute('aria-pressed') !== 'true';
      box.textContent = hidden ? real : real.replace(/[^\n]/g, '•').replace(/•{12,}/g, '••••••••••••');
      b.setAttribute('aria-pressed', hidden ? 'true' : 'false');
      b.textContent = hidden ? 'ซ่อน' : 'แสดง';
    });
  });

  // copy buttons
  document.querySelectorAll('[data-copy]').forEach(function (b) {
    b.addEventListener('click', function () {
      var el = document.getElementById(b.getAttribute('data-copy'));
      var text = el ? (el.getAttribute('data-value') || el.textContent) : '';
      var done = function () { var t = b.textContent; b.textContent = 'คัดลอกแล้ว'; setTimeout(function () { b.textContent = t; }, 1500); };
      if (navigator.clipboard) navigator.clipboard.writeText(text).then(done, function () {});
    });
  });

  // listing gallery
  document.querySelectorAll('[data-gallery]').forEach(function (g) {
    var main = g.querySelector('.main-img');
    g.querySelectorAll('.thumbs button').forEach(function (b) {
      b.addEventListener('click', function () {
        main.src = b.getAttribute('data-src');
        g.querySelectorAll('.thumbs button').forEach(function (x) { x.classList.toggle('on', x === b); });
      });
    });
  });

  // live order summary on the quick top-up form
  var tf = document.getElementById('topup-form');
  if (tf) {
    var sync = function () {
      var p = tf.querySelector('input[name=ref_id]:checked');
      var m = tf.querySelector('input[name=method]:checked');
      if (p) { document.getElementById('sum-pkg').textContent = p.getAttribute('data-label'); document.getElementById('sum-price').textContent = p.getAttribute('data-price'); }
      if (m) document.getElementById('sum-method').textContent = m.getAttribute('data-label');
    };
    tf.addEventListener('change', sync);
    sync();
  }

  // custom amount clears the preset choice
  var custom = document.getElementById('custom-amount');
  if (custom) custom.addEventListener('input', function () {
    document.querySelectorAll('input[name=amount]').forEach(function (r) { r.checked = false; });
  });

  // countdown on the payment page
  var cd = document.querySelector('[data-expires]');
  if (cd) {
    var end = new Date(cd.getAttribute('data-expires').replace(' ', 'T') + 'Z').getTime();
    var tick = function () {
      var s = Math.max(0, Math.round((end - Date.now()) / 1000));
      cd.textContent = Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
      if (s === 0) { clearInterval(iv); cd.textContent = 'หมดเวลา'; }
    };
    var iv = setInterval(tick, 1000); tick();
  }

  // flash sale countdowns: data-countdown="YYYY-MM-DD HH:MM:SS" (UTC)
  var cds = document.querySelectorAll('[data-countdown]');
  if (cds.length) {
    var pad = function (n) { return String(n).padStart(2, '0'); };
    var tickAll = function () {
      cds.forEach(function (el) {
        var end = new Date(el.getAttribute('data-countdown').replace(' ', 'T') + 'Z').getTime();
        var s = Math.max(0, Math.round((end - Date.now()) / 1000));
        var d = Math.floor(s / 86400);
        el.textContent = s ? (d ? d + ' วัน ' : '') + pad(Math.floor(s % 86400 / 3600)) + ':' + pad(Math.floor(s % 3600 / 60)) + ':' + pad(s % 60) : 'จบแล้ว';
      });
    };
    tickAll(); setInterval(tickAll, 1000);
  }

  // home banners: dots + auto-advance every 6s (paused while hovered / focused)
  document.querySelectorAll('[data-slider]').forEach(function (sl) {
    var track = sl.querySelector('.track');
    var dots = sl.querySelectorAll('.dots button');
    var n = track.children.length;
    if (n < 2) return;
    var cur = function () { return Math.round(track.scrollLeft / track.clientWidth); };
    var go = function (i) { track.scrollTo({ left: ((i + n) % n) * track.clientWidth }); };
    dots.forEach(function (d, i) { d.addEventListener('click', function () { go(i); }); });
    track.addEventListener('scroll', function () {
      var i = cur();
      dots.forEach(function (d, j) { if (j === i) d.setAttribute('aria-current', 'true'); else d.removeAttribute('aria-current'); });
    }, { passive: true });
    var paused = false;
    sl.addEventListener('mouseenter', function () { paused = true; });
    sl.addEventListener('mouseleave', function () { paused = false; });
    sl.addEventListener('focusin', function () { paused = true; });
    sl.addEventListener('focusout', function () { paused = false; });
    if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setInterval(function () { if (!paused && !document.hidden) go(cur() + 1); }, 6000);
    }
  });

  // announcement bar: closing it hides this message until the text changes
  var ann = document.querySelector('[data-announce]');
  if (ann) {
    var annKey = 'ann-closed';
    try { if (localStorage.getItem(annKey) === ann.getAttribute('data-announce')) ann.hidden = true; } catch (e) {}
    ann.querySelector('.x').addEventListener('click', function () {
      ann.hidden = true;
      try { localStorage.setItem(annKey, ann.getAttribute('data-announce')); } catch (e) {}
    });
  }

  // saved UID chips fill the UID / server fields of their form
  document.querySelectorAll('[data-fill-target]').forEach(function (b) {
    b.addEventListener('click', function () {
      var form = b.closest('form');
      var t = form.querySelector('input[name=target]');
      var s = form.querySelector('input[name=server]');
      if (t) t.value = b.getAttribute('data-fill-target');
      if (s) s.value = b.getAttribute('data-fill-server') || '';
      b.parentNode.querySelectorAll('[data-fill-target]').forEach(function (o) { o.setAttribute('aria-pressed', o === b ? 'true' : 'false'); });
    });
  });

  // lucky wheel: spin with fetch, turn the wheel so the prize lands under the pin, then show the result
  var wf = document.querySelector('[data-wheel-form]');
  var disc = document.querySelector('.wheel-disc');
  if (wf && disc && window.fetch) {
    var n = disc.querySelectorAll('path').length;
    var turned = 0;
    var btn = wf.querySelector('[data-wheel-btn]');
    var out = document.querySelector('[data-wheel-result]');
    var setText = function (sel, v) { var el = document.querySelector(sel); if (el) el.textContent = v; };
    wf.addEventListener('submit', function (e) {
      e.preventDefault();
      if (btn.disabled) return;
      btn.disabled = true;
      out.textContent = ''; out.className = 'wheel-result';
      fetch(wf.action, {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Accept': 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(new FormData(wf)).toString(),
      }).then(function (r) { return r.json().catch(function () { return { error: 'ระบบขัดข้อง ลองใหม่อีกครั้ง' }; }); }).then(function (d) {
        if (d.error) { out.textContent = d.error; btn.disabled = false; return; }
        var seg = 360 / n;
        var jitter = (Math.random() - 0.5) * seg * 0.6;
        var target = 360 - d.index * seg + jitter;              // angle that puts the prize under the pin
        var base = turned + 360 * 6;                              // at least six full turns
        turned = base + ((target - base) % 360 + 360) % 360;
        disc.style.transform = 'rotate(' + turned + 'deg)';
        var done = false;
        var finish = function () {
          if (done) return; done = true;
          out.textContent = d.message;
          out.className = 'wheel-result pop' + (d.kind === 'none' ? '' : ' win');
          setText('[data-wheel-points]', Number(d.points).toLocaleString());
          setText('[data-wheel-left]', d.left);
          setText('[data-wheel-free]', d.freeLeft);
          setText('[data-wheel-label]', d.freeLeft > 0 ? 'หมุนฟรี!' : 'หมุน (ใช้ ' + d.cost + ' แต้ม)');
          var me = document.querySelector('.me-tier');
          if (me) me.lastChild.textContent = me.lastChild.textContent.replace(/[\d,]+ แต้ม/, Number(d.points).toLocaleString() + ' แต้ม');
          btn.disabled = !d.canSpin;
        };
        disc.addEventListener('transitionend', finish, { once: true });
        setTimeout(finish, 5600);
      }).catch(function () { out.textContent = 'เชื่อมต่อไม่ได้ ลองใหม่อีกครั้ง'; btn.disabled = false; });
    });
  }

  // back office on phones: the side menu folds behind a menu button
  var adm = document.querySelector('.adm');
  var admBtn = document.querySelector('[data-adm-menu]');
  if (adm && admBtn) {
    adm.classList.add('menu-js');
    var side = adm.querySelector('.sidebar');
    admBtn.addEventListener('click', function () {
      var open = side.classList.toggle('open');
      admBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
  }

  // confirm dangerous admin actions
  document.querySelectorAll('form[data-confirm]').forEach(function (f) {
    f.addEventListener('submit', function (e) { if (!confirm(f.getAttribute('data-confirm'))) e.preventDefault(); });
  });

  // boxes that start closed on phones (e.g. the game ID filter when nothing is filtered yet)
  if (window.matchMedia('(max-width: 600px)').matches) {
    document.querySelectorAll('details[data-collapse-mobile]').forEach(function (d) { d.open = false; });
  }

  // auto-submit selects / qty steppers
  document.querySelectorAll('[data-autosubmit]').forEach(function (el) {
    el.addEventListener('change', function () {
      // fields that only make sense for the old choice (e.g. a rank of another game) are cleared first
      (el.getAttribute('data-autosubmit') || '').split(',').forEach(function (name) {
        var f = name && el.form.elements[name.trim()];
        if (f) f.value = '';
      });
      el.form.submit();
    });
  });
})();
