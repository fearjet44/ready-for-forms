(function () {
  var key = 'r4f-theme';
  var colors = { dark: '#0b111b', light: '#eef2f7' };
  var theme = 'dark';
  try {
    if (localStorage.getItem(key) === 'light') theme = 'light';
  } catch {
    // Storage may be unavailable (private mode); fall back to the default dark theme.
  }
  document.documentElement.dataset.theme = theme;
  var meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', colors[theme]);

  var path = typeof location !== 'undefined' ? String(location.pathname || '') : '';
  var sidebar = path === '/builder' || path.indexOf('/builder/') === 0 ? 'collapsed' : 'expanded';
  if (sidebar === 'expanded') {
    try {
      if (localStorage.getItem('r4f-sidebar') === 'collapsed') sidebar = 'collapsed';
    } catch {
      // Storage may be unavailable (private mode); fall back to the expanded sidebar.
    }
  }
  document.documentElement.dataset.sidebar = sidebar;
})();
