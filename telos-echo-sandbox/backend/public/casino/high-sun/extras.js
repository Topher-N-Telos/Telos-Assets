/* TELŌS app additions to High Sun: a toggle that hides the open seats and table chatter (onlookers). The player's own seat stays. */
(function () {
  var KEY = 'telos-hs-hide-onlookers';
  function get() { try { return localStorage.getItem(KEY) === '1'; } catch (e) { return false; } }
  function set(v) { try { localStorage.setItem(KEY, v ? '1' : '0'); } catch (e) {} }
  function apply(btn) { document.body.classList.toggle('hide-onlookers', get()); btn.textContent = get() ? 'SHOW ONLOOKERS' : 'HIDE ONLOOKERS'; btn.setAttribute('aria-pressed', String(get())); }
  document.addEventListener('DOMContentLoaded', function () {
    var label = document.querySelector('.players-area .section-label');
    if (!label) return;
    var btn = document.createElement('button');
    btn.type = 'button'; btn.className = 'onlookers-toggle'; btn.id = 'onlookers';
    btn.onclick = function () { set(!get()); apply(btn); };
    label.appendChild(btn); apply(btn);
  });
})();
