// 다크/라이트 테마 토글 (nit_v25 계승). 기본은 다크(index.html 의 <html class="dark">),
// 바꾼 테마는 localStorage('nit_theme')에 기억해 새로고침해도 유지한다.
export function initTheme() {
  const themeToggle = document.getElementById('theme-toggle');
  if (!themeToggle) return;
  const themeIcon = themeToggle.querySelector('.material-icons');
  const themeText = document.getElementById('theme-toggle-text');

  function update() {
    const dark = document.documentElement.classList.contains('dark');
    if (themeIcon) themeIcon.textContent = dark ? 'dark_mode' : 'wb_sunny';
    if (themeText) themeText.textContent = dark ? '다크 모드' : '라이트 모드';
  }
  update();
  themeToggle.addEventListener('click', () => {
    const dark = document.documentElement.classList.toggle('dark');
    try { localStorage.setItem('nit_theme', dark ? 'dark' : 'light'); } catch (e) { /* 저장 불가(사생활 보호 모드 등) */ }
    update();
  });
}
