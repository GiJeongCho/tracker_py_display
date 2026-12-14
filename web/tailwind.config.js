/**
 * Tailwind 설정 — static/css/tailwind.css 를 미리 빌드할 때 쓴다 (폐쇄망: 브라우저에서 CDN JIT 를 쓰지 않음).
 *
 * HTML/JS 에 새 Tailwind 클래스를 쓰면 CSS 를 다시 만들어야 화면에 반영된다:
 *   cd tracker_py_display/web && npm install && npm run build:css
 * 클래스는 아래 content 파일에서 "완성된 문자열"로만 찾는다. 'bg-' + color 처럼 조각내어 만들면 빠진다.
 *
 * @type {import('tailwindcss').Config}
 */
module.exports = {
  content: {
    relative: true,
    files: ['./index.html', './static/tabs/**/*.html', './static/js/**/*.js'],
  },
  darkMode: 'class',
  theme: {
    extend: {
      colors: {
        primary: '#ff8c00',
        'background-light': '#ffffff', 'background-dark': '#121212',
        'surface-light': '#ffffff', 'surface-dark': '#1e1e1e',
        'border-light': '#d1d5db', 'border-dark': '#333333',
        'text-light-primary': '#111827', 'text-light-secondary': '#4b5563',
        'text-dark-primary': '#e5e7eb', 'text-dark-secondary': '#9ca3af',
        // 실제 사용 클래스(dark:text-dark-primary / dark:text-dark-secondary)가
        // 참조하는 색상 키. 이게 없으면 다크 모드에서 글자색이 지정되지 않아 안 보인다.
        'dark-primary': '#e5e7eb', 'dark-secondary': '#9ca3af',
      },
      fontFamily: { display: ['Nanum Gothic', 'Roboto', 'sans-serif'] },
    },
  },
};
