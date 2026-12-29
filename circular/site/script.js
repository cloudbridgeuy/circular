const themeButton = document.querySelector('.theme-toggle');
const systemTheme = matchMedia('(prefers-color-scheme: dark)');
const themeIcons = {
  light: 'M20.9 13A9 9 0 0 1 11 3.1 9 9 0 1 0 20.9 13Z',
  dark: 'M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM12 2v2m0 16v2M2 12h2m16 0h2M4.93 4.93l1.42 1.42m11.3 11.3 1.42 1.42M4.93 19.07l1.42-1.42m11.3-11.3 1.42-1.42',
};

if (themeButton) {
  const updateThemeButton = () => {
    const theme = document.documentElement.dataset.theme || (systemTheme.matches ? 'dark' : 'light');
    themeButton.querySelector('path').setAttribute('d', themeIcons[theme]);
    themeButton.setAttribute('aria-label', `Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`);
  };

  try {
    const saved = localStorage.getItem('circular-theme');
    if (saved === 'light' || saved === 'dark') {
      document.documentElement.dataset.theme = saved;
    }
  } catch {}

  themeButton.hidden = false;
  updateThemeButton();
  systemTheme.addEventListener('change', updateThemeButton);
  themeButton.addEventListener('click', () => {
    const dark = getComputedStyle(document.documentElement).colorScheme === 'dark';
    const next = dark ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    updateThemeButton();
    try {
      localStorage.setItem('circular-theme', next);
    } catch {}
  });
}

document.querySelectorAll('.copy').forEach(button => {
  if (!navigator.clipboard) return;
  button.hidden = false;
  let reset;
  button.addEventListener('click', async () => {
    clearTimeout(reset);
    try {
      await navigator.clipboard.writeText(button.closest('.code-wrap').querySelector('code').textContent);
      button.textContent = 'Copied';
    } catch {
      button.textContent = 'Unable to copy';
    }
    reset = setTimeout(() => {
      button.textContent = 'Copy';
    }, 2000);
  });
});

