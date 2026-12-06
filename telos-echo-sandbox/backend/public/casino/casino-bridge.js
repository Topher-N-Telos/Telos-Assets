/* TELŌS app bridge (added when the standalone casino packages were placed inside the app).
   Links that used to leave for the old game directory or an external site now ask the app to close the table instead. */
(function () {
  function exit() { try { parent.postMessage({ telosCasino: 'exit' }, location.origin); } catch (e) {} }
  document.addEventListener('click', function (e) {
    var a = e.target.closest && e.target.closest('a[href]');
    if (!a) return;
    var h = a.getAttribute('href');
    if (h === '/' || h === './' || /chatgpt\.site/.test(h)) { e.preventDefault(); exit(); }
  }, true);
})();
