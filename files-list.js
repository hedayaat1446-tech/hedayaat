// Lists documents uploaded from the admin panel inside [data-files="<category>"] containers.
// When a container gets files, the "not published yet" box next to it is hidden.
(function () {
  var boxes = document.querySelectorAll('[data-files]');
  if (!boxes.length) return;
  var en = document.documentElement.lang === 'en';
  function esc(t) { return String(t == null ? '' : t).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function size(b) { return b > 1048576 ? (b / 1048576).toFixed(1) + (en ? ' MB' : ' م.ب') : Math.max(1, Math.round(b / 1024)) + (en ? ' KB' : ' ك.ب'); }
  function date(d) {
    try { return new Intl.DateTimeFormat(en ? 'en-GB' : 'ar-SA-u-ca-gregory-nu-latn', { year: 'numeric', month: 'long', day: 'numeric' }).format(new Date(d + 'T12:00:00')); } catch (e) { return d; }
  }
  var icons = { PDF: 'bi-file-earmark-pdf', DOCX: 'bi-file-earmark-word', XLSX: 'bi-file-earmark-excel', PPTX: 'bi-file-earmark-ppt', JPG: 'bi-file-earmark-image', PNG: 'bi-file-earmark-image' };
  fetch('/api/files', { headers: { Accept: 'application/json' } })
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(function (res) {
      var files = (res && res.data) || [];
      boxes.forEach(function (box) {
        var cat = box.getAttribute('data-files');
        var list = files.filter(function (f) { return f.category === cat; });
        if (!list.length) return;
        box.innerHTML = list.map(function (f) {
          var title = en && f.titleEn ? f.titleEn : f.title;
          var view = f.ext === 'PDF' || f.ext === 'JPG' || f.ext === 'PNG';
          return '<a class="file-row" href="' + esc(f.href) + '" target="_blank" rel="noopener"' + (view ? '' : ' download') + '>' +
            '<span class="file-row-ic file-' + esc(f.ext.toLowerCase()) + '"><i class="bi ' + (icons[f.ext] || 'bi-file-earmark') + '" aria-hidden="true"></i></span>' +
            '<span class="file-row-copy"><strong>' + esc(title) + '</strong>' + (f.description ? '<small>' + esc(f.description) + '</small>' : '') +
            '<em>' + esc(f.ext) + ' · ' + esc(size(f.size)) + ' · ' + esc(date(f.date)) + '</em></span>' +
            '<span class="file-row-act">' + (view ? (en ? 'View' : 'عرض') : (en ? 'Download' : 'تحميل')) + ' <i class="bi ' + (view ? 'bi-eye' : 'bi-download') + '" aria-hidden="true"></i></span></a>';
        }).join('');
        box.hidden = false;
        var empty = box.parentElement && box.parentElement.querySelector('.gov-empty, .empty-state');
        if (empty) empty.hidden = true;
      });
    })
    .catch(function () {});
})();
