// 앱 진입점 (module). nit_v25 구조 계승: 공통 초기화 → tab-loader → 탭 모듈 동적 import.
import { initTheme } from './common/theme.js';
import { initSidebar } from './common/sidebar.js';
import { statusStore } from './common/status-store.js';
import { tabLoader } from './utils/tab-loader.js';

class App {
  constructor() {
    this.currentTab = null;
    this.tabs = { dashboard: null, control: null, eta: null, analytics: null, report: null, faction: null, models: null };
    this.tabButtonMap = {
      dashboard: 'btn-dashboard', control: 'btn-control', eta: 'btn-eta',
      analytics: 'btn-analytics', report: 'btn-report', faction: 'btn-faction',
      models: 'btn-models',
    };
    // 라벨링 1~4 는 탭 하나(iframe)의 화면 이동이라 일반 탭과 따로 둔다 (tabs/labeling.js).
    this.labelButtonMap = {
      videos: 'btn-lbl-videos', segments: 'btn-lbl-segments',
      label: 'btn-lbl-label', datasets: 'btn-lbl-datasets',
    };
  }

  async init() {
    initTheme();
    initSidebar();
    this._wireBackendSetting();

    // 단일 상태 폴러 시작(사이드바 배지 + nit-status 이벤트)
    statusStore.start();

    try { await tabLoader.preload(); } catch (e) { /* best-effort */ }
    try { await this.switchTab('dashboard'); }
    catch (e) { setTimeout(() => this.switchTab('dashboard').catch(() => {}), 500); }

    this.setupNavigation();
  }

  _wireBackendSetting() {
    const be = document.getElementById('backend-input');
    const btn = document.getElementById('btn-backend');
    if (be) be.value = localStorage.getItem('nit_backend') || '';
    if (btn && be) btn.addEventListener('click', () => {
      const v = be.value.trim();
      if (v) localStorage.setItem('nit_backend', v); else localStorage.removeItem('nit_backend');
      location.reload();
    });
  }

  setupNavigation() {
    Object.entries(this.tabButtonMap).forEach(([tab, btnId]) => {
      const b = document.getElementById(btnId);
      if (b) b.addEventListener('click', () => this.switchTab(tab));
    });
    Object.entries(this.labelButtonMap).forEach(([route, btnId]) => {
      const b = document.getElementById(btnId);
      if (b) b.addEventListener('click', () => this.openLabeling(route));
    });
  }

  async openLabeling(route) {
    if (this.currentTab && this.currentTab !== 'labeling') {
      const prev = this.tabs[this.currentTab];
      if (prev && prev.destroy) { try { prev.destroy(); } catch (e) { /* ignore */ } }
    }
    try {
      const module = await import('./tabs/labeling.js');
      this.tabs.labeling = module;
      this.currentTab = 'labeling';
      // iframe 안에서 화면이 바뀌어도 사이드바 강조가 따라가게 콜백을 넘긴다.
      module.show(route, (r) => {
        if (this.currentTab !== 'labeling') return;
        this.resetAllTabButtons();
        this.activateButton(this.labelButtonMap[r]);
      });
      this.resetAllTabButtons();
      this.activateButton(this.labelButtonMap[route]);
    } catch (error) {
      console.error('Error opening labeling:', error);
    }
  }

  resetAllTabButtons() {
    [...Object.values(this.tabButtonMap), ...Object.values(this.labelButtonMap)].forEach((id) => {
      const b = document.getElementById(id);
      if (!b) return;
      b.classList.remove('bg-primary', 'text-white');
      b.classList.add('text-text-light-secondary', 'dark:text-dark-secondary', 'hover:bg-gray-200', 'dark:hover:bg-gray-700');
    });
  }
  activateTabButton(tab) {
    this.activateButton(this.tabButtonMap[tab]);
  }
  activateButton(btnId) {
    const b = document.getElementById(btnId);
    if (!b) return;
    b.classList.remove('text-text-light-secondary', 'dark:text-dark-secondary', 'hover:bg-gray-200', 'dark:hover:bg-gray-700');
    b.classList.add('bg-primary', 'text-white');
  }

  async switchTab(tabName) {
    if (this.currentTab && this.tabs[this.currentTab] && this.tabs[this.currentTab].destroy) {
      try { this.tabs[this.currentTab].destroy(); } catch (e) { /* ignore */ }
    }
    this.resetAllTabButtons();
    await tabLoader.load(tabName);
    try {
      const module = await import(`./tabs/${tabName}.js`);
      this.tabs[tabName] = module;
      if (module.init) module.init();
      this.currentTab = tabName;
      this.activateTabButton(tabName);
    } catch (error) {
      console.error(`Error initializing tab ${tabName}:`, error);
    }
  }
}

const app = new App();
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => app.init());
else app.init();
