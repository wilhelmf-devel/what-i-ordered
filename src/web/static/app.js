// Progressive enhancement: submit check controls without reloading the page and swap in the
// updated card. Without JavaScript the forms work as plain POST + redirect.
(function () {
  'use strict';
  var toast = document.getElementById('toast');
  var errorText = (document.getElementById('msg-error') || {}).innerHTML || 'Error';
  var toastTimer;

  function showToast(text) {
    if (!toast) return;
    toast.textContent = text;
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toast.hidden = true; }, 4000);
  }

  document.addEventListener('submit', function (ev) {
    var form = ev.target;
    if (!form.hasAttribute || !form.hasAttribute('data-js-action') || !window.fetch) return;
    ev.preventDefault();
    var card = form.closest('[data-order-card]');
    var button = form.querySelector('button');
    var raw = form.elements.value.value;
    var value = form.action.indexOf('/arrived') !== -1 ? raw === 'true' : (raw === '' ? null : raw);
    var idx = card && button ? Array.prototype.indexOf.call(card.querySelectorAll('button'), button) : -1;
    if (button) { button.setAttribute('aria-busy', 'true'); button.disabled = true; }

    fetch(form.action, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ value: value, view: card ? card.getAttribute('data-view') : 'list' }),
      credentials: 'same-origin'
    })
      .then(function (res) { if (!res.ok) throw new Error(String(res.status)); return res.json(); })
      .then(function (data) {
        if (!card || !data.html) { location.reload(); return; }
        var tmp = document.createElement('div');
        tmp.innerHTML = data.html.trim();
        var fresh = tmp.firstElementChild;
        card.replaceWith(fresh);
        // Keep keyboard / screen reader focus on the same control.
        var again = idx >= 0 ? fresh.querySelectorAll('button')[idx] : null;
        if (again && again.disabled === false) again.focus();
      })
      .catch(function () {
        if (button) { button.removeAttribute('aria-busy'); button.disabled = false; }
        showToast(errorText);
      });
  });
})();
